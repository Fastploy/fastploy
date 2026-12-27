/**
 * The control plane's side of the control-plane restore drill (tools/drills/dr-33-control-plane-restore.sh), run
 * against the drill's PostgreSQL, which the drill restores to an earlier point with deploy/backup.sh. It plays the
 * control plane and keeps what two Agents applied, A and B of one Compute, in the state file:
 *
 *   tsx tools/drills/dr-33-control-plane.ts seed STATE       a Compute whose Servers A and B own a Cron job each at
 *       epoch 1; the database's cluster recorded; each Agent applies its first document
 *   tsx tools/drills/dr-33-control-plane.ts lost STATE       the time the restore will lose: A's job moves to B at
 *       epoch 2, and both Agents apply the documents that follow
 *   tsx tools/drills/dr-33-control-plane.ts restored STATE DIR
 *       after the restore: the start notices it and holds the Compute; no document goes out and renewals name none;
 *       each Agent's heartbeat brings back its epochs and generation; once both reported, the documents keep the move
 *       at a generation B takes, and A is told the job moved. Writes B's applied, stale and caught-up documents to
 *       DIR for the Agent's own check (agent/internal/runtime/testdata/dr33), and prints one JSON line.
 *
 * It needs DATABASE_URL.
 */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import dataAccess from "@/server/adapters/db.client";
import { pendingContext, sourceOf } from "@/server/compute/agent-work-sources";
import controlPlaneReleaseService from "@/server/runtime/control-plane-release.service";
import controlPlaneRestoreService from "@/server/runtime/control-plane-restore.service";
import netConfigService from "@/server/runtime/net-config.service";
import serverLeaseService from "@/server/runtime/server-lease.service";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import type { AgentLeaseReport } from "@/shared/agent-protocol/v1/runtime";

const client = () => dataAccess.client;
const NIGHTLY = "cron:nightly";
const HOURLY = "cron:hourly";

type Applied = Awaited<ReturnType<typeof desiredBy>>;
/** What the drill's two Agents hold: the documents they applied and the epochs they have seen. */
type State = {
    computeId: string;
    a: string;
    b: string;
    applied: Record<"a" | "b", Applied>;
    seen: Record<"a" | "b", AgentLeaseReport["epochs"]>;
};

const load = async (file: string) => JSON.parse(await readFile(file, "utf8")) as State;
const save = (file: string, state: State) => writeFile(file, `${JSON.stringify(state, null, 2)}\n`);

/** The document the control plane makes for a Server now, and its revision. */
async function desiredBy(serverId: string) {
    const desired = await workloadDesiredService.desiredFor(serverId);
    return { revision: desired.revision, document: desired.document() };
}

/** Each Agent applies the document the control plane makes for it now. */
async function applyAll(state: State) {
    for (const key of ["a", "b"] as const) {
        state.applied[key] = await desiredBy(state[key]);
        await workloadDesiredService.recordApplied(state[key], state.applied[key].revision);
    }
}

async function seed(file: string) {
    const organization = await client().organization.create({
        data: { id: crypto.randomUUID(), name: "DR-33", slug: `dr-33-${crypto.randomUUID()}`, createdAt: new Date() },
    });
    const compute = await client().compute.create({
        data: { organizationId: organization.id, name: "DR-33", status: "READY" },
    });
    const server = (name: string) =>
        client().computeNode.create({
            data: {
                computeId: compute.id,
                name,
                status: "ACTIVE",
                // Never used: the drill's Agents only apply documents.
                identityPublicKey: `ed25519:${name}`,
                sealingPublicKey: `age1${name}`,
                capabilities: ["workloads", "net"],
            },
        });
    const [a, b] = [await server("dr-33-a"), await server("dr-33-b")];
    await client().workloadOwnership.createMany({
        data: [
            { workload: NIGHTLY, serverId: a.id, epoch: 1 },
            { workload: HOURLY, serverId: b.id, epoch: 1 },
        ],
    });
    await controlPlaneRestoreService.detect();
    const state: State = {
        computeId: compute.id,
        a: a.id,
        b: b.id,
        applied: {} as State["applied"],
        seen: {
            a: [{ workload: NIGHTLY, epoch: 1, held: true }],
            b: [{ workload: HOURLY, epoch: 1, held: true }],
        },
    };
    await applyAll(state);
    await save(file, state);
    console.log(JSON.stringify({ generations: generations(state) }));
}

/** The lost time: the job moves from A to B at epoch 2, as a takeover after a loss of A does, and both apply. */
async function lost(file: string) {
    const state = await load(file);
    await client().workloadOwnership.update({
        where: { workload: NIGHTLY },
        data: { serverId: state.b, epoch: 2, movedFrom: state.a, since: new Date() },
    });
    await applyAll(state);
    state.seen = {
        a: [{ workload: NIGHTLY, epoch: 2, held: false }],
        b: [
            { workload: HOURLY, epoch: 1, held: true },
            { workload: NIGHTLY, epoch: 2, held: true },
        ],
    };
    await save(file, state);
    console.log(JSON.stringify({ generations: generations(state), owner: await owner() }));
}

const generations = (state: State) => ({
    a: state.applied.a.document.generation,
    b: state.applied.b.document.generation,
});
const owner = () =>
    client().workloadOwnership.findUnique({ where: { workload: NIGHTLY }, select: { serverId: true, epoch: true } });

/** The kinds the Server's work sources would send it now. */
async function pending(serverId: string) {
    const server = await client().computeNode.findUniqueOrThrow({ where: { id: serverId } });
    const context = pendingContext(server, { now: new Date(), unfinished: [], capable: () => true });
    const kinds = [];
    for (const kind of ["workloads.desired", "net.config"] as const) {
        const candidates = await sourceOf(kind)?.pending(server as never, context);
        if (candidates?.length) kinds.push(kind);
    }
    return kinds;
}

/** A heartbeat of the Agent: what it has seen and the generation it applied, renewing its lease. */
async function heartbeat(serverId: string, epochs: AgentLeaseReport["epochs"], generation: number) {
    await client().$transaction((tx) =>
        serverLeaseService.renew(tx, serverId, { watchingMs: 3_600_000, contacts: [], epochs, generation }, new Date()),
    );
    return serverLeaseService.answer(serverId);
}

async function restored(file: string, directory: string) {
    const state = await load(file);
    const report: Record<string, unknown> = { ownerAfterRestore: await owner() };
    report.detected = await controlPlaneRestoreService.detect();
    report.held = await controlPlaneRestoreService.held(state.computeId);
    report.sentWhileHeld = { a: await pending(state.a), b: await pending(state.b) };
    // The document the restored control plane would send B, made from what it remembers.
    const stale = await desiredBy(state.b);
    report.staleGeneration = stale.document.generation;
    report.renewalWhileHeld = await heartbeat(state.a, state.seen.a, state.applied.a.document.generation);
    report.releasedBeforeB = await controlPlaneReleaseService.releaseAdopted();
    await heartbeat(state.b, state.seen.b, state.applied.b.document.generation);
    report.ownerAfterAdoption = await owner();
    report.released = await controlPlaneReleaseService.releaseAdopted();
    const caughtUp = await desiredBy(state.b);
    report.caughtUp = { generation: caughtUp.document.generation, ownership: caughtUp.document.ownership };
    report.aOwnership = (await workloadDesiredService.desiredFor(state.a)).ownership;
    report.moved = (await netConfigService.desiredFor(state.computeId)).document.moved;
    report.sentAfter = { a: await pending(state.a), b: await pending(state.b) };
    const documents = { applied: state.applied.b, stale, "caught-up": caughtUp };
    for (const [name, { revision, document }] of Object.entries(documents)) {
        await writeFile(path.join(directory, `${name}.json`), JSON.stringify({ revision, document }));
    }
    console.log(JSON.stringify(report));
}

const commands: Record<string, (file: string, directory: string) => Promise<void>> = { seed, lost, restored };

const [command = "", file = "", directory = "."] = process.argv.slice(2);
const done =
    commands[command]?.(file, directory) ?? Promise.reject(new Error("Usage: see the top of dr-33-control-plane.ts"));
done.then(
    () => client().$disconnect(),
    async (error: unknown) => {
        console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
        process.exitCode = 1;
        await client().$disconnect();
    },
);

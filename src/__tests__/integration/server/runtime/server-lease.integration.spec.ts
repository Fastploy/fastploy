import { performance } from "node:perf_hooks";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import serverLeaseService from "@/server/runtime/server-lease.service";
import { HEARTBEAT_FRESH_MS, MOVE_WAIT_MS, VOUCHED_AFTER_MS } from "@/server/runtime/server-loss.utils";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import { netConfigZodModel } from "@/shared/agent-protocol/v1/net";
import type { AgentLeaseReport } from "@/shared/agent-protocol/v1/runtime";

const LOST = { noSession: true, noHandshake: true, outsideProbeFails: true };

/**
 * Server leases against PostgreSQL and the real handlers: a heartbeat's answer renews the lease with the database's
 * clock and names the Server's revision and epochs, contact ages become database times never earlier than the real
 * contact, Agents' epochs are adopted, the documents carry the takeover set, the moved workloads and the ownership, and
 * the verdict on a lost Server reads every member's renewal.
 */
describe("Server leases", () => {
    const ctx = createPrismaTestContext("server-lease");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "server-lease-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "server-lease-integration-gateway-key-1");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    async function servers(count: number) {
        fake = await startFakeAgent({ servers: count });
        return fake.servers;
    }

    const clock = async () =>
        (await db().$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`)[0]?.now ?? new Date(0);

    /** A heartbeat after the snapshot the control plane wants first; answers its body. */
    async function heartbeat(server: FakeServer, lease: Partial<AgentLeaseReport> = {}) {
        if (!(await db().serverEventCursor.findUnique({ where: { serverId: server.id } }))?.epoch) {
            expect((await server.report(server.journal.snapshot())).status).toBe(200);
        }
        const answer = await server.report(server.journal.heartbeat({ ...server.journal.lease, ...lease }));
        expect(answer.status).toBe(200);
        return answer.body as { lease: { revision: string | null; epochs: { workload: string; epoch: number }[] } };
    }

    const owner = (workload: string) => db().workloadOwnership.findUnique({ where: { workload } });

    /** A Cron job's workload ("cron:<id>") on an App of the fake Agent's Compute. */
    async function cronWorkload(name: string) {
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake?.computeId ?? "" } });
        const { project, environment } = await createTestProjectAndEnvironment(
            `server-lease-${name}`,
            organizationId,
            fake?.computeId ?? "",
        );
        const app = await db().app.create({
            data: { name: `app-${name}`, projectId: project.id, environmentId: environment.id },
        });
        const job = await db().appCronJob.create({
            data: { appId: app.id, name, schedule: "0 3 * * *", command: "true" },
        });
        return `cron:${job.id}`;
    }

    /** A PostgreSQL App's workload ("postgres:<appId>"), streaming its WAL on a Continuous PostgreSQL schedule. */
    async function postgresWorkload(name: string) {
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake?.computeId ?? "" } });
        const { project, environment } = await createTestProjectAndEnvironment(
            `server-lease-${name}`,
            organizationId,
            fake?.computeId ?? "",
        );
        const app = await db().app.create({
            data: { name, appType: "POSTGRES", projectId: project.id, environmentId: environment.id },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                name: `storage-${name}`,
                organizationId,
                bucketName: "test",
                endpoint: "https://storage.example.test",
                region: "test",
                encryptedAccessKeyId: "test",
                encryptedSecretKey: "test",
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId,
                computeId: fake?.computeId ?? "",
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: `${name} continuous backups`,
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 3 * * *",
                encryptedRecoveryKey: "test",
            },
        });
        return { workload: `postgres:${app.id}`, appId: app.id, policyId: policy.id };
    }

    it("renews with the database's clock, and turns contact ages into times never earlier than the contact", async () => {
        const [a, b] = await servers(2);
        if (!a || !b) throw new Error("two Servers");
        const before = await clock();
        // B contacted A four seconds before A's heartbeat left.
        const contact = new Date(before.getTime() - 4_000);
        const answer = await heartbeat(a, { watchingMs: 60_000, contacts: [{ server: b.id, ageMs: 4_000 }] });
        const after = await clock();

        const lease = await db().serverLease.findUniqueOrThrow({ where: { serverId: a.id } });
        expect(lease.renewedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
        expect(after.getTime()).toBeGreaterThanOrEqual(lease.renewedAt.getTime());
        expect(lease.watchingSince).toEqual(new Date(lease.renewedAt.getTime() - 60_000));
        const [stored] = lease.contacts as { server: string; at: string }[];
        expect(stored?.server).toBe(b.id);
        expect(new Date(stored?.at ?? 0).getTime()).toBeGreaterThanOrEqual(contact.getTime());
        expect(new Date(stored?.at ?? 0)).toEqual(new Date(lease.renewedAt.getTime() - 4_000));
        // A Server that never held a document is sent none, so its renewal names no revision.
        expect(answer.lease).toEqual({ revision: null, epochs: [] });

        // A heartbeat sent before the one that renewed last, or more than 30 s ago, renews nothing.
        for (const ago of [1_000, HEARTBEAT_FRESH_MS + 1_000]) {
            const stale = await a.report({
                ...a.journal.heartbeat({ ...a.journal.lease, contacts: [] }),
                sentAt: new Date(Date.now() - ago).toISOString(),
            });
            expect(stale.body).toMatchObject({ lease: null });
            expect(await db().serverLease.findUniqueOrThrow({ where: { serverId: a.id } })).toMatchObject({
                renewedAt: lease.renewedAt,
                contacts: lease.contacts,
            });
        }

        // Only a heartbeat's answer renews.
        const events = await a.report(a.journal.events([{ replica: "r-gone", container: null }]));
        expect(events.body).toMatchObject({ lease: null });
        const renewed = await db().serverLease.findUniqueOrThrow({ where: { serverId: a.id } });
        expect(renewed.renewedAt).toEqual(lease.renewedAt);
    });

    it("adopts the Agents' higher epochs, says which moved, and clears the move once the old owner saw it", async () => {
        const [a, b, c] = await servers(3);
        if (!a || !b || !c) throw new Error("three Servers");
        const workload = await cronWorkload("nightly");

        await heartbeat(b, { epochs: [{ workload, epoch: 2, held: true }] });
        expect(await owner(workload)).toMatchObject({ serverId: b.id, epoch: 2, movedFrom: null });

        // A restore lost the move to A at epoch 3: A's report brings it back, moved from B.
        const answer = await heartbeat(a, { epochs: [{ workload, epoch: 3, held: true }] });
        expect(await owner(workload)).toMatchObject({ serverId: a.id, epoch: 3, movedFrom: b.id });
        expect(answer.lease).toEqual({ revision: expect.stringMatching(/^sha256:/), epochs: [{ workload, epoch: 3 }] });

        // B still holding epoch 2 changes nothing; the documents say what moved and who owns it.
        await heartbeat(b, { epochs: [{ workload, epoch: 2, held: true }] });
        expect(await owner(workload)).toMatchObject({ serverId: a.id, epoch: 3, movedFrom: b.id });
        for (const server of [a, b, c]) await agentWorkService.deliver(server.id);
        const net = netConfigZodModel.parse(c.latest("net.config")?.payload);
        expect(net.moved).toEqual([{ workload, from: b.id, epoch: 3 }]);
        expect(net.servers.map(({ server }) => server)).toEqual([a.id, b.id, c.id].toSorted());
        expect(a.latest("workloads.desired")?.payload).toMatchObject({ ownership: [{ workload, epoch: 3 }] });

        // Once B reports the move's epoch, its peers stop answering "moved".
        await heartbeat(b, { epochs: [{ workload, epoch: 3, held: false }] });
        expect(await owner(workload)).toMatchObject({ serverId: a.id, epoch: 3, movedFrom: null });
    });

    it("never brings back the ownership of a Cron job that was deleted, so its Server's document stays the same", async () => {
        const [a] = await servers(1);
        if (!a) throw new Error("a Server");
        const kept = await cronWorkload("kept");
        const gone = await cronWorkload("gone");
        await db().workloadOwnership.create({ data: { workload: kept, serverId: a.id, epoch: 1 } });
        await db().appCronJob.delete({ where: { id: gone.slice("cron:".length) } });
        // The Agent held the deleted job before it was deleted, and keeps saying so.
        const epochs = [
            { workload: gone, epoch: 1, held: true },
            { workload: kept, epoch: 1, held: true },
        ];

        await heartbeat(a, { epochs });
        const { revision } = await workloadDesiredService.desiredFor(a.id);
        await heartbeat(a, { epochs });

        expect(await owner(gone)).toBeNull();
        expect(await owner(kept)).toMatchObject({ serverId: a.id, epoch: 1 });
        expect((await workloadDesiredService.desiredFor(a.id)).revision).toBe(revision);
    });

    it("never brings back the ownership of a database that was deleted or stopped streaming", async () => {
        const [a] = await servers(1);
        if (!a) throw new Error("a Server");
        const kept = await postgresWorkload("kept");
        const deleted = await postgresWorkload("deleted");
        const stopped = await postgresWorkload("stopped");
        await db().workloadOwnership.create({ data: { workload: kept.workload, serverId: a.id, epoch: 1 } });
        await db().app.delete({ where: { id: deleted.appId } });
        await db().backupPolicy.update({ where: { id: stopped.policyId }, data: { enabled: false } });
        // The Agent held all three before, and keeps saying so.
        const epochs = [kept, deleted, stopped].map(({ workload }) => ({ workload, epoch: 1, held: true }));

        await heartbeat(a, { epochs });
        const { revision } = await workloadDesiredService.desiredFor(a.id);
        await heartbeat(a, { epochs });

        expect(await owner(deleted.workload)).toBeNull();
        expect(await owner(stopped.workload)).toBeNull();
        expect(await owner(kept.workload)).toMatchObject({ serverId: a.id, epoch: 1 });
        expect((await workloadDesiredService.desiredFor(a.id)).revision).toBe(revision);
    });

    it("records the takeover set of the network document a Server applied", async () => {
        const [a, b, c] = await servers(3);
        if (!a || !b || !c) throw new Error("three Servers");
        await agentWorkService.deliver(a.id);
        const server = await db().computeNode.findUniqueOrThrow({ where: { id: a.id } });
        expect(server.netTakeover.toSorted()).toEqual([b.id, c.id].toSorted());
    });

    describe("the verdict on a lost Server", () => {
        /**
         * A lost, its last renewal 200 s ago; B and C renewed since, with the contacts `contacts` gives as ages from T0
         * (`sinceT0`); the worker observing for an hour.
         */
        async function lostServer(
            contacts: (lost: string, sinceT0: (ms: number) => number) => AgentLeaseReport["contacts"],
        ) {
            const [a, b, c] = await servers(3);
            if (!a || !b || !c) throw new Error("three Servers");
            await heartbeat(a);
            const t0 = new Date((await clock()).getTime() - MOVE_WAIT_MS.cron - 20_000);
            await db().serverLease.update({ where: { serverId: a.id }, data: { renewedAt: t0 } });
            for (const member of [b, c]) {
                const sent = await clock();
                const sinceT0 = (ms: number) => sent.getTime() - (t0.getTime() + ms);
                await heartbeat(member, { watchingMs: 3_600_000, contacts: contacts(a.id, sinceT0) });
            }
            const now = await clock();
            const context = {
                kind: "cron" as const,
                signals: LOST,
                disturbed: false,
                observingSince: new Date(now.getTime() - 3_600_000),
            };
            return { a, b, c, t0, context };
        }

        /** The latest contact with `lost` the members' renewals hold, on the database's clock. */
        async function lastContact(lost: string) {
            const leases = await db().serverLease.findMany({ where: { serverId: { not: lost } } });
            const times = leases.flatMap(({ contacts }) =>
                (contacts as { server: string; at: string | null }[]).flatMap(({ server, at }) =>
                    server === lost && at ? [new Date(at).getTime()] : [],
                ),
            );
            return new Date(Math.max(...times));
        }

        /** The verdict once the worker's monotonic clock has waited as long as the database's since it saw T0. */
        async function waited(lostServerId: string, context: Parameters<typeof serverLeaseService.verdict>[1]) {
            const now = vi.spyOn(performance, "now").mockReturnValue(0);
            await serverLeaseService.verdict(lostServerId, context);
            now.mockReturnValue(MOVE_WAIT_MS.cron);
            return serverLeaseService.verdict(lostServerId, context);
        }

        it("moves only once the worker's own clock has waited too", async () => {
            const { a, t0, context } = await lostServer((lost) => [
                { server: lost, ageMs: MOVE_WAIT_MS.cron + 60_000 },
            ]);
            const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
            expect(await serverLeaseService.verdict(a.id, context)).toEqual({
                decision: "wait",
                reason: "WAIT_MONOTONIC",
            });
            now.mockReturnValue(1_000 + MOVE_WAIT_MS.cron);
            expect(await serverLeaseService.verdict(a.id, context)).toEqual({ decision: "move", since: t0 });
        });

        it("moves a Server its peers heard from for seconds after T0, with due times only after the last contact", async () => {
            // A went off 8 s after its last renewal and kept probing until then.
            const { a, context } = await lostServer((lost, sinceT0) => [{ server: lost, ageMs: sinceT0(8_000) }]);
            const verdict = await waited(a.id, context);
            expect(verdict).toEqual({ decision: "move", since: await lastContact(a.id) });
        });

        it("is blocked by a contact from T0 + L - P - P/2 on: the lost Server may still be running", async () => {
            const { a, context } = await lostServer((lost, sinceT0) => [
                { server: lost, ageMs: sinceT0(VOUCHED_AFTER_MS + 1_000) },
            ]);
            expect(await waited(a.id, context)).toMatchObject({ decision: "blocked", reason: "MEMBER_CONTACTED" });
        });

        it("is blocked by a member the lost Server contacted recently, whose clock ten minutes behind unblocks nothing", async () => {
            // C's next heartbeat says it was sent ten minutes ago and reports no contact: it renews nothing.
            const { a, c, context } = await lostServer((lost) => [{ server: lost, ageMs: 1_000 }]);
            const sent = await c.report({
                ...c.journal.heartbeat({ ...c.journal.lease, contacts: [{ server: a.id, ageMs: null }] }),
                sentAt: new Date(Date.now() - 600_000).toISOString(),
            });
            expect(sent.body).toMatchObject({ lease: null });
            expect(await waited(a.id, context)).toMatchObject({
                decision: "blocked",
                reason: "MEMBER_CONTACTED",
            });
        });

        it("never takes a held-up heartbeat's contacts for later ones, which would move a job its Server still runs", async () => {
            // Both members heard from A at T0 + 100 s. Heartbeats each built 100 s ago, when A's last contact was 130 s
            // old, arrive now: taken, they would put that contact at T0 + 70 s, before T0 + 75 s.
            const { a, b, c, context } = await lostServer((lost, sinceT0) => [
                { server: lost, ageMs: sinceT0(100_000) },
            ]);
            for (const member of [b, c]) {
                const held = await member.report({
                    ...member.journal.heartbeat({
                        ...member.journal.lease,
                        contacts: [{ server: a.id, ageMs: 130_000 }],
                    }),
                    sentAt: new Date(Date.now() - 100_000).toISOString(),
                });
                expect(held.status).toBe(200);
                expect(held.body).toMatchObject({ lease: null });
            }
            expect(await waited(a.id, context)).toMatchObject({ decision: "blocked", reason: "MEMBER_CONTACTED" });
        });
        it("is blocked by a member without a session, and never moves on a one-Server Compute", async () => {
            const { a, b, context } = await lostServer(() => []);
            await db().agentSession.updateMany({ where: { serverId: b.id }, data: { closedAt: new Date() } });
            await db().serverEventCursor.update({ where: { serverId: b.id }, data: { heartbeatAt: new Date(0) } });
            expect(await waited(a.id, context)).toEqual({
                decision: "blocked",
                reason: "MEMBER_SILENT",
                serverId: b.id,
            });

            await db().computeNode.updateMany({ where: { id: { not: a.id } }, data: { roles: ["build"] } });
            expect(await serverLeaseService.verdict(a.id, context)).toEqual({
                decision: "blocked",
                reason: "NO_TAKEOVER_SET",
            });
        });
    });

    it("renews after a Server corrects its clock", async () => {
        const [a] = await servers(1);
        if (!a) throw new Error("Missing Server");
        await heartbeat(a);
        await a.report({
            ...a.journal.heartbeat(a.journal.lease),
            sentAt: new Date((await clock()).getTime() + 105000).toISOString(),
        });
        const corrected = await heartbeat(a);
        expect(corrected.lease).not.toBeNull();
    });
});

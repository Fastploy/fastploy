import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type * as z from "zod";
import {
    AGENT_WORK_KINDS,
    type AgentWorkItem,
    type AgentWorkKind,
    agentWorkZodModel,
    requiredCapabilities,
} from "@/shared/agent-protocol/v1";
import { agentResultZodModel, MAX_RESULT_BYTES } from "@/shared/agent-protocol/v1/work";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { serverPath } from "@/shared/utils/dashboard-paths.utils";
import dataAccess from "../adapters/db.client";
import alertService, { serverSubjectName } from "../alerts/alert.service";
import { withLease } from "../utils/lease.utils";
import { bytesWithin } from "../utils/limited-body.utils";
import {
    AGENT_WORK_SOURCES,
    baseOf,
    FINAL_STATES,
    pendingContext,
    sourceOf,
    type WorkCandidate,
    type WorkOutcome,
    type WorkServer,
} from "./agent-work-sources";
import { APPLIED_REVISION, isKeptDocument, LOST_REVISION } from "./applied-documents.utils";
import { gatewayKey } from "./gateway-key.utils";
import { privateGatewayUrl } from "./gateway-url.utils";
import { signalNodeWork } from "./node-work-signal.utils";

type AgentResult = z.infer<typeof agentResultZodModel>;

const DELIVERY_TIMEOUT_MS = 5_000;
/** Finished items are kept this long, so a late second delivery's result is still recognised. */
const KEEP_FINISHED_MS = 30 * 24 * 3_600_000;
/** Longer than any tell takes, so a slow tell is not told twice; and only the claim's holder finishes it. */
const APPLY_STALE_MS = 10 * 60_000;
/** After this many failed tells of an item's states, Fastploy gives up: the item fails and its Server is alerted. */
const MAX_APPLY_ATTEMPTS = 10;
/** An item the Agent started is given up on this long after its deadline, which is when it had to start. */
const RUNNING_GRACE_MS = 24 * 3_600_000;
const ALERT_WINDOW_MS = 24 * 3_600_000;
/** Two of the Agent's 5-minute pulls. */
const EXPIRY_GRACE_MS = 10 * 60_000;
const MAX_PENDING = 1000;
/**
 * A Server's sources are read together: one after another, a hundred reads would hold up every step that waits for its
 * Server's work, such as a database's while it moves. The process's other reads keep half of the connections.
 */
const SOURCES_AT_ONCE = 5;
/**
 * A reverted trial puts a pair's earlier document back, a rollout an App's earlier endpoints: each return is a new
 * item, `<source>#<n>`.
 */
const RECURRING: readonly string[] = [
    "security.desired",
    "mesh.config",
    "proxy.config",
    "net.config",
    "workloads.desired",
    "storage.credentials",
    "security.operation",
    "reboot",
    // An image refused for room is made again once its Server's deletions are done (volume.service.ts
    // `waitForDeletions`), a copy's sender with its receiver.
    "volume.create",
    "volume.resize",
    "volume.clone",
    "volumes.copy",
];
/**
 * A bundle the Server could not install, or reported lost, is sent again after two of the worker's 5-minute passes
 * rather than on every sync.
 */
const RETRIED_AFTER_MS: Readonly<Record<string, number>> = {
    "bundle.apply": 10 * 60_000,
    // A Volume's image something mounts waits until its Server reports it unmounted (volume.service.ts `deletionsDue`).
    "volume.delete": 10 * 60_000,
    "volume.quarantine": 10 * 60_000,
    // A copy a Replica still mounts goes to returned/ once that Replica stopped.
    "volume.return": 10 * 60_000,
    // A snapshot a task still binds goes once that task ended.
    "volume.snapshotDelete": 10 * 60_000,
    // An Agent that restarted while it stopped a task goes on with the task.
    "task.cancel": 10 * 60_000,
};
/** A document that failed goes out again after a minute, then after twice as long each time it fails again. */
const DOCUMENT_RETRY_MS = 60_000;
const MAX_DOCUMENT_RETRY_MS = 3_600_000;
/** Cleanup keeps its item while the item runs, so it is never retired early. */
const NEVER_RETIRED: readonly string[] = ["cleanup"];

const serverSelect = {
    id: true,
    computeId: true,
    name: true,
    revokedAt: true,
    fencedAt: true,
    capabilities: true,
    securityAppliedRevision: true,
    meshAppliedRevision: true,
    proxyAppliedRevision: true,
    storageAppliedRevision: true,
    workloadsAppliedRevision: true,
    netAppliedRevision: true,
    sealingPublicKey: true,
    roles: true,
    entranceAddress: true,
    entranceLeftAt: true,
    securityCheckRequestedAt: true,
    securityReport: { select: { collectedAt: true } },
    bundleVersion: true,
    bundleSha256: true,
    agentSessions: {
        where: { closedAt: null },
        orderBy: { connectedAt: "desc" },
        take: 1,
        select: { connectedAt: true },
    },
} satisfies Prisma.ComputeNodeSelect;

type ServerRow = Prisma.ComputeNodeGetPayload<{ select: typeof serverSelect }>;

const attemptSelect = { source: true, state: true, refused: true, finishedAt: true } satisfies Prisma.AgentWorkSelect;

type Attempt = Prisma.AgentWorkGetPayload<{ select: typeof attemptSelect }>;

const workSelect = {
    id: true,
    kind: true,
    source: true,
    revision: true,
    payload: true,
    deadline: true,
    state: true,
    attempt: true,
    output: true,
    error: true,
    data: true,
    refused: true,
    applyingSince: true,
    applyingClaim: true,
    applyAttempts: true,
    sentAt: true,
    finishedAt: true,
} satisfies Prisma.AgentWorkSelect;

type WorkRow = Prisma.AgentWorkGetPayload<{ select: typeof workSelect }>;

type Change = {
    state: WorkOutcome["state"] | null;
    output: string | null;
    error: string | null;
    data: unknown;
    refused?: true;
};

function outcomeOf(row: WorkRow): WorkOutcome {
    return {
        state: row.state as WorkOutcome["state"],
        output: row.output,
        error: row.error,
        data: row.data ?? null,
        ...(row.refused ? { refused: true as const } : {}),
    };
}

/** One an instance has been telling it for ten minutes, or a final state that neither finished it nor is being told. */
function unapplied(row: WorkRow, now: Date) {
    if (row.finishedAt) return false;
    if (row.applyingSince) return row.applyingSince.getTime() < now.getTime() - APPLY_STALE_MS;
    return isFinalState(row.state);
}

function settled<T>(result: PromiseSettledResult<T>): T {
    if (result.status === "rejected") throw result.reason;
    return result.value;
}

function occurrenceOf(source: string) {
    const match = /#(\d+)$/.exec(source);
    return match ? Number(match[1]) : 0;
}

/**
 * Not the same state of the same attempt again, not an older attempt, nothing after a final state, and not RUNNING
 * again once the attempt reported more.
 */
function changes(row: Pick<WorkRow, "state" | "attempt">, result: Pick<AgentResult, "state" | "attempt">) {
    if (isFinalState(row.state) || result.attempt < row.attempt) return false;
    if (result.attempt > row.attempt) return true;
    return result.state !== row.state && !(result.state === "RUNNING" && row.state !== "PENDING");
}

const isFinalState = (state: string) => FINAL_STATES.includes(state);

const finishedMs = ({ finishedAt }: Attempt) => finishedAt?.getTime() ?? 0;

/**
 * A document that failed stays wanted until the Server applies it, so it goes out again, less often the longer it
 * fails. At once in a new session: the Server may have been repaired meanwhile.
 */
function documentDue(attempts: Attempt[], sessionSince: Date | undefined, now: Date) {
    const latestFirst = attempts.toSorted((a, b) => finishedMs(b) - finishedMs(a));
    const [latest] = latestFirst;
    if (latest?.state !== "FAILED" || latest.refused) return true;
    if (sessionSince && finishedMs(latest) < sessionSince.getTime()) return true;
    const otherwise = latestFirst.findIndex(({ state }) => state !== "FAILED");
    const failures = otherwise < 0 ? latestFirst.length : otherwise;
    const wait = Math.min(DOCUMENT_RETRY_MS * 2 ** (failures - 1), MAX_DOCUMENT_RETRY_MS);
    return finishedMs(latest) <= now.getTime() - wait;
}

/**
 * A retry the Agent would only refuse again is not made: the first refusal already says why, and the retry follows the
 * Agent's update.
 */
function makesAnother(
    kind: AgentWorkKind,
    existing: Attempt[],
    { now, refused, sessionSince }: { now: Date; refused: boolean; sessionSince: Date | undefined },
) {
    if (existing.length === 0) return true;
    if (existing.some(({ finishedAt }) => !finishedAt)) return false;
    if (RECURRING.includes(kind)) {
        if (!AGENT_WORK_KINDS[kind].document) return true;
        return refused ? !existing.some((attempt) => attempt.refused) : documentDue(existing, sessionSince, now);
    }
    const wait = RETRIED_AFTER_MS[kind];
    const latest = Math.max(...existing.map(({ finishedAt }) => finishedAt?.getTime() ?? 0));
    return wait !== undefined && !refused && latest <= now.getTime() - wait;
}

function refusalOf(item: AgentWorkItem, capabilities: string[]) {
    const missing = requiredCapabilities(item).filter((capability) => !capabilities.includes(capability));
    if (missing.length === 0) return null;
    const names = missing.map((capability) => `"${capability}"`).join(" and ");
    return `This Server's Agent cannot do this: it lacks the ${names} ${missing.length === 1 ? "capability" : "capabilities"}. Update the Agent on this Server, then try again.`;
}

function asItem(row: Pick<WorkRow, "id" | "kind" | "revision" | "payload" | "deadline">): AgentWorkItem {
    return agentWorkZodModel.parse({
        id: row.id,
        kind: row.kind,
        revision: row.revision,
        payload: row.payload,
        deadline: row.deadline.toISOString(),
    });
}

/** A document sent and not answered for may be applied already, so the revision before it does not count as held. */
function withUnanswered(server: ServerRow, unfinished: WorkRow[]): ServerRow {
    const unanswered = unfinished.flatMap(({ kind, sentAt, state, revision }) =>
        sentAt && !isFinalState(state) && isKeptDocument(kind) && server[APPLIED_REVISION[kind]] !== revision
            ? [[APPLIED_REVISION[kind], LOST_REVISION]]
            : [],
    );
    return { ...server, ...Object.fromEntries(unanswered) };
}

/** The kinds of work to read; undefined reads every kind. */
type Kinds = readonly string[] | undefined;
/** The deliveries running in this process, by Server, with what was asked for meanwhile. */
const deliveries = new Map<string, { next?: { kinds: Kinds } }>();

function readableResult(kind: string, result: AgentResult) {
    const schema: z.ZodType | undefined = (AGENT_WORK_KINDS[kind as AgentWorkKind] as { result?: z.ZodType })?.result;
    return result.data === null || schema?.safeParse(result.data).success;
}

/** What answers both. */
const together = (a: { kinds: Kinds } | undefined, kinds: Kinds) => ({
    kinds: !a ? kinds : a.kinds && kinds ? [...new Set([...a.kinds, ...kinds])] : undefined,
});
const deliveryLease = (serverId: string) => `fastploy:agent-work:${serverId}`;

class AgentWorkService {
    /**
     * When a delivery could not reach an open session, it goes again after each of these waits: an Agent installing its
     * Server bundle may not answer for seconds, and without a delivery it asks for its work only every 5 minutes.
     */
    redeliverAfterMs: readonly number[] = [5_000, 15_000, 45_000];

    async pending(serverId: string): Promise<AgentWorkItem[]> {
        return withLease(deliveryLease(serverId), async () => {
            await this.sync(serverId);
            const rows = await this.unsent(serverId);
            if (rows.length > 0) {
                await dataAccess.client.agentWork.updateMany({
                    where: { id: { in: rows.map(({ id }) => id) } },
                    data: { sentAt: new Date() },
                });
            }
            return rows.map(asItem);
        });
    }

    /**
     * A Server without an open session gets its work when it opens one. An item the Agent refuses, or whose answer
     * cannot be read, is logged and does not hold back the others.
     *
     * One delivery at a time per Server: one that read its unsent items before another retired a document and sent
     * the newer one would send the retired document last, and the Agent applies documents in the order they come, so a
     * Server would keep a removed block or an old password. A delivery asked for while one runs in this process returns
     * at once and the running one goes round again, so a burst of changes makes two deliveries rather than one each.
     *
     * With `kinds`, only their new work is made; everything unsent goes out either way.
     */
    async deliver(serverId: string, { kinds, retry = 0 }: { kinds?: Kinds; retry?: number } = {}) {
        const running = deliveries.get(serverId);
        if (running) {
            running.next = together(running.next, kinds);
            return;
        }
        const delivery: { next?: { kinds: Kinds } } = { next: { kinds } };
        deliveries.set(serverId, delivery);
        let reached = true;
        try {
            while (delivery.next) {
                const wanted = delivery.next.kinds;
                delivery.next = undefined;
                reached = await withLease(deliveryLease(serverId), () => this.deliverHeld(serverId, wanted));
            }
        } finally {
            deliveries.delete(serverId);
        }
        if (!reached) this.deliverLater(serverId, retry);
    }

    private deliverLater(serverId: string, retry: number) {
        const wait = this.redeliverAfterMs[retry];
        if (wait === undefined) return;
        const again = () =>
            CatchUtils.detach(this.deliver(serverId, { retry: retry + 1 }), `[Agent work] Server ${serverId}'s work`);
        setTimeout(again, wait).unref();
    }

    /** False when the open session did not answer. */
    private async deliverHeld(serverId: string, kinds: Kinds) {
        await this.sync(serverId, kinds);
        const session = await dataAccess.client.agentSession.findFirst({
            where: { serverId, closedAt: null },
            select: { gatewayUrl: true },
        });
        const base = session && privateGatewayUrl(session.gatewayUrl);
        const key = gatewayKey();
        if (!base || !key) return true;
        for (const row of await this.unsent(serverId)) {
            // Before it goes out: an Agent may have taken it although no answer came.
            await dataAccess.client.agentWork.update({ where: { id: row.id }, data: { sentAt: new Date() } });
            const answer = await sendThroughGateway(base, key, serverId, asItem(row));
            if (answer.kind === "unreachable") return false;
            if (answer.kind === "refused") {
                console.warn(`[Agent work] Server ${serverId}'s Agent did not take item ${row.id}: ${answer.reason}`);
                continue;
            }
            try {
                const outcome = await this.record(serverId, answer.result);
                if (outcome !== "recorded") {
                    console.warn(`[Agent work] The Agent's answer for item ${row.id} was ${outcome}.`);
                }
            } catch (error) {
                console.error(`[Agent work] The Agent's answer for item ${row.id} was not recorded.`, error);
            }
        }
        return true;
    }

    /**
     * The item is claimed before its source hears a state, so two instances recording the same result apply it once.
     */
    async record(serverId: string, result: AgentResult): Promise<"recorded" | "unknown" | "invalid"> {
        // A RUNNING reply can commit between reading the item and claiming a later state.
        for (let attempt = 0; attempt < 3; attempt++) {
            const outcome = await this.tryRecord(serverId, result);
            if (outcome !== "retry") return outcome;
        }
        throw new Error("The work changed while recording its result. Send it again.");
    }

    private async tryRecord(serverId: string, result: AgentResult) {
        const row = await dataAccess.client.agentWork.findFirst({
            where: { id: result.workId, serverId },
            select: workSelect,
        });
        if (!row) return "unknown";
        if (!readableResult(row.kind, result)) {
            await this.recordUnreadable(serverId, result.workId, result.state);
            return "invalid";
        }
        if (result.state === "RUNNING" && result.data !== null && (await this.tellRunning(serverId, row, result)))
            return "recorded";
        if (!changes(row, result)) {
            const same = row.state === result.state && row.attempt === result.attempt;
            if (same && unapplied(row, new Date())) await this.reapply(serverId, row, new Date());
            return "recorded";
        }
        const applied = await this.apply(serverId, row, result.attempt, {
            state: result.state === "RUNNING" ? null : result.state,
            output: result.output,
            error: result.error,
            data: result.data,
        });
        if (!applied && !row.finishedAt) return "retry";
        // What it should hold may have changed back meanwhile, which looked like nothing to send until this result.
        if (isKeptDocument(row.kind) && isFinalState(result.state)) signalNodeWork(serverId, [row.kind]);
        return "recorded";
    }

    /** The Agent drops such a result. */
    async recordUnreadable(serverId: string, workId: string, state: string | undefined) {
        if (state === "RUNNING") return;
        const row = await dataAccess.client.agentWork.findFirst({
            where: { id: workId, serverId },
            select: workSelect,
        });
        if (!row || row.finishedAt || isFinalState(row.state)) return;
        await this.apply(serverId, row, row.attempt, {
            state: "FAILED",
            output: null,
            error: "Fastploy could not read the Agent's result.",
            data: null,
        });
    }

    /** Runs every 5 minutes, so an item whose wake-up was lost, or whose answer did not arrive, goes out again. */
    async reconcile(now = new Date()) {
        const stale = new Date(now.getTime() - APPLY_STALE_MS);
        const unappliedRows = await dataAccess.client.agentWork.findMany({
            where: {
                finishedAt: null,
                OR: [{ applyingSince: { lt: stale } }, { applyingSince: null, state: { in: FINAL_STATES } }],
            },
            select: { ...workSelect, serverId: true },
            take: 1000,
        });
        for (const row of unappliedRows) {
            await this.reapply(row.serverId, row, now).catch((error) =>
                console.error(`[Agent work] Item ${row.id} was not applied to its source.`, error),
            );
        }
        await this.expire(now, "PENDING", EXPIRY_GRACE_MS, "The Server's Agent did not take this before its deadline.");
        await this.expire(
            now,
            "RUNNING",
            RUNNING_GRACE_MS,
            "The Server's Agent did not finish this within a day of its deadline.",
        );
        const servers = await dataAccess.client.computeNode.findMany({
            where: { revokedAt: null, fencedAt: null, agentSessions: { some: { closedAt: null } } },
            select: { id: true },
        });
        await mapConcurrent(servers, 4, ({ id }) =>
            this.deliver(id).catch((error) => console.error(`[Agent work] Server ${id} was not sent its work.`, error)),
        );
        await this.raiseAlerts(now);
        await dataAccess.client.agentWork.deleteMany({
            where: { finishedAt: { lt: new Date(now.getTime() - KEEP_FINISHED_MS) } },
        });
    }

    private async expire(now: Date, state: "PENDING" | "RUNNING", grace: number, error: string) {
        const expired = await dataAccess.client.agentWork.findMany({
            where: { finishedAt: null, state, applyingSince: null, deadline: { lt: new Date(now.getTime() - grace) } },
            select: { ...workSelect, serverId: true },
            take: 1000,
        });
        for (const row of expired) {
            await this.apply(row.serverId, row, row.attempt, {
                state: "FAILED",
                output: null,
                error,
                data: null,
            }).catch((failed) => console.error(`[Agent work] Item ${row.id} could not be expired.`, failed));
        }
    }

    private async raiseAlerts(now: Date) {
        const givenUp = await dataAccess.client.agentWork.findMany({
            where: { givenUpAt: { gte: new Date(now.getTime() - ALERT_WINDOW_MS) } },
            orderBy: { givenUpAt: "desc" },
            select: {
                kind: true,
                error: true,
                server: {
                    select: {
                        id: true,
                        name: true,
                        computeId: true,
                        compute: { select: { name: true, organizationId: true } },
                    },
                },
            },
        });
        const byServer = Map.groupBy(givenUp, ({ server }) => server.id);
        await alertService.reconcile(
            "SERVER_WORK_FAILED",
            Array.from(byServer.values(), ([latest, ...older]) => ({
                organizationId: latest.server.compute.organizationId,
                kind: "SERVER_WORK_FAILED" as const,
                subjectId: latest.server.id,
                subjectName: serverSubjectName(latest.server.name, latest.server.compute.name),
                path: serverPath(latest.server.computeId, latest.server.name),
                detail: `Fastploy could not record what the Server did for ${older.length + 1} work item${older.length > 0 ? "s" : ""} in the last day, most recently ${latest.kind}.\n${latest.error ?? ""}`,
                computeId: latest.server.computeId,
            })),
        );
    }

    private unsent(serverId: string) {
        return dataAccess.client.agentWork.findMany({
            where: { serverId, finishedAt: null, state: { notIn: FINAL_STATES } },
            select: workSelect,
            orderBy: { createdAt: "asc" },
            take: MAX_PENDING,
        });
    }

    /** A newer lockdown revision retires an older one; a request that expired or was answered otherwise ends. */
    private async sync(serverId: string, kinds?: Kinds, now = new Date()) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: serverSelect,
        });
        if (!server || server.revokedAt || server.fencedAt) return;
        // Until its first session's hello, a Server's capabilities are not known: its work waits at its sources.
        const heard = await dataAccess.client.agentSession.findFirst({ where: { serverId }, select: { id: true } });
        if (!heard) return;
        const unfinished = await dataAccess.client.agentWork.findMany({
            where: { serverId, finishedAt: null },
            select: workSelect,
        });
        await this.refuseUnsupported(server, unfinished);
        const capable = (kind: AgentWorkKind) => {
            const capability: string | null = AGENT_WORK_KINDS[kind].capability;
            return !capability || server.capabilities.includes(capability);
        };
        const context = pendingContext(server, { now, unfinished, capable });
        const known = withUnanswered(server, unfinished);
        const sources = AGENT_WORK_SOURCES.filter(
            (source) => !kinds || source.kinds.some((kind) => kinds.includes(kind)),
        );
        const read = await mapConcurrent(sources, SOURCES_AT_ONCE, async (source) => {
            const [candidates, kept] = await Promise.allSettled([
                source.pending(known, context),
                source.kept?.(server),
            ]);
            return { source, candidates, kept };
        });
        // Made in the sources' order, which is the order a Server gets it in.
        for (const { source, ...answers } of read) {
            try {
                const candidates = settled(answers.candidates);
                await this.makeMissing(server, candidates, unfinished, now);
                const kept = settled(answers.kept) ?? [];
                const wanted = new Set([...candidates, ...kept].map(({ kind, source: key }) => `${kind} ${key}`));
                const retired = unfinished.filter(
                    ({ kind, source: key }) =>
                        source.kinds.includes(kind as AgentWorkKind) &&
                        !NEVER_RETIRED.includes(kind) &&
                        !wanted.has(`${kind} ${baseOf(key)}`),
                );
                if (retired.length > 0) await this.retire(server, retired, now);
            } catch (error) {
                console.error(
                    `[Agent work] Work for Server ${server.name} was not made from ${source.kinds.join(", ")}.`,
                    error,
                );
            }
        }
    }

    /**
     * An item whose state is being told to its source stays until it was told. The Agent may still apply a document it
     * was sent, and nothing takes its result then, so what the Server holds is unknown until it answers for the next.
     */
    private async retire(server: ServerRow, items: WorkRow[], now: Date) {
        await dataAccess.client.$transaction(async (transaction) => {
            const retired = await transaction.agentWork.updateManyAndReturn({
                where: {
                    id: { in: items.map(({ id }) => id) },
                    finishedAt: null,
                    applyingSince: null,
                    state: { notIn: FINAL_STATES },
                },
                data: { finishedAt: now },
                select: { kind: true, sentAt: true },
            });
            const unanswered = retired.flatMap(({ kind, sentAt }) =>
                sentAt && isKeptDocument(kind) ? [[APPLIED_REVISION[kind], LOST_REVISION]] : [],
            );
            if (unanswered.length > 0)
                await transaction.computeNode.update({
                    where: { id: server.id },
                    data: Object.fromEntries(unanswered),
                });
        });
    }

    private async refuseUnsupported(server: WorkServer, unfinished: WorkRow[]) {
        for (const row of unfinished) {
            if (row.state !== "PENDING" || row.applyingSince) continue;
            const refusal = refusalOf(asItem(row), server.capabilities);
            if (!refusal) continue;
            await this.apply(server.id, row, row.attempt, {
                state: "FAILED",
                output: null,
                error: refusal,
                data: null,
                refused: true,
            }).catch((error) => console.error(`[Agent work] Item ${row.id} was not refused.`, error));
        }
    }

    /** One of `unfinished` may have got its result since, which a source read before that does not know. */
    private async makeMissing(server: ServerRow, candidates: WorkCandidate[], unfinished: WorkRow[], now: Date) {
        const open = new Set(unfinished.map(({ kind, source }) => `${kind} ${baseOf(source)}`));
        const missing = candidates.filter(({ kind, source }) => !open.has(`${kind} ${source}`));
        for (const candidate of missing) await this.make(server, candidate, now);
    }

    private async make(server: ServerRow, candidate: WorkCandidate, now: Date) {
        const existing = await dataAccess.client.agentWork.findMany({
            where: {
                serverId: server.id,
                kind: candidate.kind,
                OR: [{ source: candidate.source }, { source: { startsWith: `${candidate.source}#` } }],
            },
            select: attemptSelect,
        });
        const item = agentWorkZodModel.parse({
            id: "00000000-0000-4000-8000-000000000000",
            kind: candidate.kind,
            revision: candidate.revision,
            payload: candidate.payload,
            deadline: candidate.deadline.toISOString(),
        });
        const refusal = refusalOf(item, server.capabilities);
        const sessionSince = server.agentSessions[0]?.connectedAt;
        if (!makesAnother(candidate.kind, existing, { now, refused: refusal !== null, sessionSince })) return;
        // The next occurrence after the latest: older ones are deleted a month after they finished.
        const latest = Math.max(-1, ...existing.map(({ source }) => occurrenceOf(source)));
        const source = latest < 0 ? candidate.source : `${candidate.source}#${latest + 1}`;
        const claim = refusal ? randomUUID() : null;
        let made: WorkRow;
        try {
            made = await dataAccess.client.agentWork.create({
                data: {
                    serverId: server.id,
                    kind: candidate.kind,
                    source,
                    revision: candidate.revision,
                    payload: candidate.payload as Prisma.InputJsonValue,
                    deadline: candidate.deadline,
                    // A refusal is told to its source like any other final state, and again later if it was not.
                    ...(refusal
                        ? { state: "FAILED", error: refusal, refused: true, ...claimed(claim, now), applyAttempts: 1 }
                        : {}),
                },
                select: workSelect,
            });
        } catch (error) {
            // Another instance made it first.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return;
            throw error;
        }
        if (claim) await this.tellClaimed(server.id, made, outcomeOf(made), claim, 1);
    }

    /**
     * A source that fails gives the claim back, so the Agent's next try applies it again; a claim that cannot be given
     * back is told again ten minutes later. Only the holder of the claim finishes or gives it back.
     */
    private async apply(serverId: string, row: WorkRow, attempt: number, change: Change) {
        const state = change.state ?? "RUNNING";
        const claim = change.state ? randomUUID() : null;
        const { count } = await dataAccess.client.agentWork.updateMany({
            where: { id: row.id, state: row.state, attempt: row.attempt, finishedAt: null },
            data: {
                state,
                attempt,
                output: change.output,
                error: change.error,
                data: change.data === null ? Prisma.DbNull : (change.data as Prisma.InputJsonValue),
                refused: change.refused ?? false,
                ...claimed(claim, new Date()),
                ...(claim ? { applyAttempts: { increment: 1 } } : {}),
            },
        });
        if (count === 0) return false;
        if (!claim || !change.state) return true;
        await this.tellClaimed(serverId, row, { ...change, state: change.state }, claim, row.applyAttempts + 1, () =>
            this.giveBack(row, state, attempt, claim),
        );
        return true;
    }

    private async tellClaimed(
        serverId: string,
        row: WorkRow,
        outcome: WorkOutcome,
        claim: string,
        tries: number,
        giveBack: () => Promise<void> = async () => undefined,
    ) {
        try {
            await this.tell(serverId, row, outcome);
        } catch (error) {
            const settle = tries >= MAX_APPLY_ATTEMPTS ? this.giveUp(row.id, claim, error) : giveBack();
            await settle.catch((failed: unknown) =>
                console.error(`[Agent work] Item ${row.id} keeps a state its source was not told of.`, failed),
            );
            throw error;
        }
        await this.finish(row.id, outcome.state, claim);
    }

    /** Only while the claim is still ours. */
    private async giveBack(row: WorkRow, state: string, attempt: number, claim: string) {
        await dataAccess.client.agentWork.updateMany({
            where: { id: row.id, state, attempt, applyingClaim: claim, finishedAt: null },
            data: {
                state: row.state,
                attempt: row.attempt,
                output: row.output,
                error: row.error,
                data: row.data === null ? Prisma.DbNull : (row.data as Prisma.InputJsonValue),
                refused: row.refused,
                applyingSince: row.applyingSince,
                applyingClaim: row.applyingClaim,
            },
        });
    }

    private async giveUp(id: string, claim: string, error: unknown) {
        const now = new Date();
        const reason = error instanceof Error ? error.message : String(error);
        await dataAccess.client.agentWork.updateMany({
            where: { id, applyingClaim: claim, finishedAt: null },
            data: {
                state: "FAILED",
                error: `Fastploy could not record this item's result after ${MAX_APPLY_ATTEMPTS} tries: ${reason}`.slice(
                    0,
                    4000,
                ),
                finishedAt: now,
                givenUpAt: now,
                ...claimed(null, now),
            },
        });
    }

    /** Claimed again first, so it is told once. */
    private async reapply(serverId: string, row: WorkRow, now: Date) {
        const claim = randomUUID();
        const { count } = await dataAccess.client.agentWork.updateMany({
            where: {
                id: row.id,
                state: row.state,
                attempt: row.attempt,
                finishedAt: null,
                applyingClaim: row.applyingClaim,
                applyingSince: row.applyingSince,
            },
            data: { ...claimed(claim, now), applyAttempts: { increment: 1 } },
        });
        if (count === 0) return;
        await this.tellClaimed(serverId, row, outcomeOf(row), claim, row.applyAttempts + 1);
    }

    /** The Agent sends it again until it is acknowledged. */
    private async tellRunning(serverId: string, row: WorkRow, result: AgentResult) {
        const running = sourceOf(row.kind)?.running;
        if (!running || isFinalState(row.state) || result.attempt < row.attempt) return false;
        if (row.state === "RUNNING" && JSON.stringify(row.data) === JSON.stringify(result.data)) return true;
        const { count } = await dataAccess.client.agentWork.updateMany({
            where: { id: row.id, state: { in: ["PENDING", "RUNNING"] }, finishedAt: null },
            data: { state: "RUNNING", attempt: result.attempt, data: result.data as Prisma.InputJsonValue },
        });
        const server =
            count > 0
                ? await dataAccess.client.computeNode.findUnique({ where: { id: serverId }, select: serverSelect })
                : null;
        if (server) await running(server, row, result.data);
        return true;
    }

    private async tell(serverId: string, row: WorkRow, outcome: WorkOutcome) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: serverSelect,
        });
        if (server) await sourceOf(row.kind)?.record(server, row, outcome);
    }

    /** Only the holder of the claim finishes it. */
    private async finish(id: string, state: string, claim: string) {
        await dataAccess.client.agentWork.updateMany({
            where: { id, applyingClaim: claim, finishedAt: null },
            data: { ...claimed(null, new Date()), ...(isFinalState(state) ? { finishedAt: new Date() } : {}) },
        });
    }
}

function claimed(claim: string | null, now: Date) {
    return { applyingClaim: claim, applyingSince: claim ? now : null };
}

type GatewayAnswer =
    { kind: "result"; result: AgentResult } | { kind: "refused"; reason: string } | { kind: "unreachable" };

/** No redirect is followed: the request carries the gateway key. */
async function sendThroughGateway(base: string, key: string, serverId: string, item: AgentWorkItem) {
    let response: Response;
    let text: string;
    try {
        response = await fetch(`${base}/server/${serverId}/agent/v1/work`, {
            method: "POST",
            headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
            body: JSON.stringify(item),
            redirect: "error",
            signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });
        const answer = await bytesWithin(response, MAX_RESULT_BYTES);
        if (!answer) return { kind: "refused", reason: "answered more than a result holds" } satisfies GatewayAnswer;
        text = answer.toString("utf8");
    } catch {
        return { kind: "unreachable" } satisfies GatewayAnswer;
    }
    return readAnswer(response.status, text, item.id);
}

function readAnswer(status: number, text: string, workId: string): GatewayAnswer {
    if ([502, 503, 504].includes(status)) return { kind: "unreachable" };
    if (status !== 202) return { kind: "refused", reason: `answered ${status}` };
    const parsed = agentResultZodModel.safeParse(jsonOrUndefined(text));
    if (!parsed.success || parsed.data.workId !== workId) return { kind: "refused", reason: "answered another result" };
    return { kind: "result", result: parsed.data };
}

function jsonOrUndefined(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

const agentWorkService = new AgentWorkService();
export default agentWorkService;

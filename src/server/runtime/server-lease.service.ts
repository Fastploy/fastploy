import { performance } from "node:perf_hooks";
import type { Prisma } from "@prisma/client";
import type { AgentLeaseReport, AgentOwnershipEpoch } from "@/shared/agent-protocol/v1/runtime";
import { runsWorkloads } from "@/shared/model/server-info.model";
import dataAccess from "../adapters/db.client";
import { LOST_REVISION } from "../compute/applied-documents.utils";
import { serverConnected } from "../compute/server-connection.utils";
import controlPlaneRestoreService from "./control-plane-restore.service";
import {
    earliestMove,
    HEARTBEAT_FRESH_MS,
    type LossEvidence,
    type LossMember,
    type LossVerdict,
    leaseContactsZodModel,
    serverLossVerdict,
} from "./server-loss.utils";
import workloadDesiredService from "./workload-desired.service";
import { HIGHEST_REPORTED, postgresWorkload, volumeWorkload } from "./workload-ownership.utils";
import { cronWorkload } from "./workload-plan.utils";

type Transaction = Prisma.TransactionClient;

type LossContext = Pick<LossEvidence, "kind" | "signals" | "disturbed" | "observingSince">;

const MEMBER_SELECT = {
    id: true,
    roles: true,
    agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
    eventCursor: { select: { heartbeatAt: true } },
    lease: { select: { renewedAt: true, watchingSince: true, contacts: true } },
} as const;
type MemberRow = Prisma.ComputeNodeGetPayload<{ select: typeof MEMBER_SELECT }>;

/** One without a row is silent. */
function lossMember(serverId: string, row: MemberRow | undefined, lostServerId: string, now: Date): LossMember {
    if (!row) return { serverId, connected: false, renewedAt: null, watchingSince: null, contactAt: null };
    const sessionOpen = row.agentSessions.length > 0;
    const contact = leaseContactsZodModel
        .catch([])
        .parse(row.lease?.contacts)
        .find(({ server }) => server === lostServerId);
    return {
        serverId,
        connected: serverConnected({ sessionOpen, heartbeatAt: row.eventCursor?.heartbeatAt }, now),
        renewedAt: row.lease?.renewedAt ?? null,
        watchingSince: row.lease?.watchingSince ?? null,
        contactAt: contact?.at ? new Date(contact.at) : null,
    };
}

/**
 * T0 is the database's `clock_timestamp()` written in the heartbeat's transaction before the answer leaves. Epochs the
 * Agents report are adopted when higher than the rows', so a move a restore of the control plane lost is kept.
 */
class ServerLeaseService {
    private readonly observed = new Map<string, { t0: number; ms: number }>();

    /** So each is told once. */
    private readonly stale = new Set<string>();

    /**
     * A heartbeat outside the clock window or before the last valid renewal has contacts that would stand for
     * a time they do not cover.
     */
    async renew(transaction: Transaction, serverId: string, lease: AgentLeaseReport, sentAt: Date): Promise<boolean> {
        const [clock] = await transaction.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
        if (!clock) throw new Error("The database's clock did not answer.");
        const now = clock.now.getTime();
        const stored = await transaction.serverLease.findUnique({
            where: { serverId },
            select: { sentAt: true, renewedAt: true },
        });
        // A clock correction must not wait for a timestamp that was already too far ahead when recorded.
        const previous =
            stored?.sentAt && stored.sentAt.getTime() - stored.renewedAt.getTime() <= HEARTBEAT_FRESH_MS
                ? stored.sentAt
                : null;
        if (Math.abs(now - sentAt.getTime()) > HEARTBEAT_FRESH_MS || (previous && previous > sentAt)) {
            if (!this.stale.has(serverId))
                console.warn(
                    `[Runtime] Server ${serverId}'s heartbeat was sent at ${sentAt.toISOString()}, outside the clock window or before the last one; it renews nothing. Check the Server's clock and its connection.`,
                );
            this.stale.add(serverId);
            return false;
        }
        this.stale.delete(serverId);
        const epochs = await ownEpochs(transaction, serverId, lease.epochs);
        const data = {
            renewedAt: clock.now,
            sentAt,
            watchingSince: new Date(now - lease.watchingMs),
            contacts: lease.contacts.map(({ server, ageMs }) => ({
                server,
                at: ageMs === null ? null : new Date(now - ageMs).toISOString(),
            })),
            epochs,
        };
        await transaction.serverLease.upsert({ where: { serverId }, create: { serverId, ...data }, update: data });
        await this.adoptEpochs(transaction, serverId, epochs);
        await this.adoptGeneration(transaction, serverId, lease.generation);
        return true;
    }

    /**
     * Until `tx` ends, no heartbeat of the Server renews its lease, so its next renewal is answered from what `tx`
     * decided. Answers the last renewal, null for none.
     */
    async holdRenewals(tx: Transaction, serverId: string): Promise<Date | null> {
        await tx.$queryRaw`SELECT 1 FROM "server_lease" WHERE "serverId" = ${serverId} FOR UPDATE`;
        const lease = await tx.serverLease.findUnique({ where: { serverId }, select: { renewedAt: true } });
        return lease?.renewedAt ?? null;
    }

    /** While its Compute is held after a restore, neither: a renewal then lets no fenced workload run again. */
    async answer(serverId: string): Promise<{ revision: string | null; epochs: AgentOwnershipEpoch[] }> {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { workloadsAppliedRevision: true, compute: { select: { restoreHeldSince: true } } },
        });
        if (server?.compute.restoreHeldSince) return { revision: null, epochs: [] };
        const desired = await workloadDesiredService.desiredFor(serverId);
        const none = !server?.workloadsAppliedRevision && desired.empty;
        return { revision: none ? null : desired.revision, epochs: desired.ownership };
    }

    async verdict(lostServerId: string, context: LossContext): Promise<LossVerdict> {
        return serverLossVerdict(await this.evidence(lostServerId, context));
    }

    /** With the earliest time the wait lets it move. */
    async verdictAndMoveAt(lostServerId: string, context: LossContext) {
        const evidence = await this.evidence(lostServerId, context);
        return { verdict: serverLossVerdict(evidence), moveAt: earliestMove(evidence) };
    }

    private async evidence(lostServerId: string, context: LossContext): Promise<LossEvidence> {
        const [clock] = await dataAccess.client.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
        if (!clock) throw new Error("The database's clock did not answer.");
        const { now } = clock;
        const lost = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: lostServerId },
            select: { computeId: true, netTakeover: true, lease: { select: { renewedAt: true } } },
        });
        const servers = await dataAccess.client.computeNode.findMany({
            where: { computeId: lost.computeId },
            select: MEMBER_SELECT,
        });
        const t0 = lost.lease?.renewedAt ?? context.observingSince;
        const memberIds = new Set([
            ...lost.netTakeover,
            ...servers.filter((server) => runsWorkloads(server.roles)).map(({ id }) => id),
        ]);
        memberIds.delete(lostServerId);
        const rows = new Map(servers.map((server) => [server.id, server]));
        const members = [...memberIds].map((id) => lossMember(id, rows.get(id), lostServerId, now));
        const since = context.observingSince;
        const allRenewedSince = servers.every((server) => !!server.lease && server.lease.renewedAt >= since);
        return {
            ...context,
            t0,
            now,
            allRenewedSince,
            monotonic: { observedMs: this.firstObserved(lostServerId, t0), nowMs: performance.now() },
            members,
        };
    }

    /** A later T0 starts again. */
    private firstObserved(serverId: string, t0: Date): number {
        const seen = this.observed.get(serverId);
        if (seen?.t0 === t0.getTime()) return seen.ms;
        const ms = performance.now();
        this.observed.set(serverId, { t0: t0.getTime(), ms });
        return ms;
    }

    /**
     * Only a restore of the control plane loses a document the Agent applied: the generation is raised past it and the
     * Compute held.
     */
    private async adoptGeneration(transaction: Transaction, serverId: string, generation: number) {
        if (generation > HIGHEST_REPORTED) return;
        const behind = await transaction.computeNode.updateMany({
            where: { id: serverId, workloadsGeneration: { lt: generation } },
            data: {
                workloadsGeneration: generation,
                workloadsContent: null,
                workloadsAppliedRevision: LOST_REVISION,
            },
        });
        if (behind.count > 0) await controlPlaneRestoreService.holdBehind(transaction, serverId);
    }

    /**
     * Only a restore of the control plane can leave the rows behind an Agent. A volume's are never adopted: an Agent
     * goes on reporting the epoch at which it was given one that a later restore elsewhere took away.
     */
    private async adoptEpochs(transaction: Transaction, serverId: string, reported: AgentLeaseReport["epochs"]) {
        const epochs = reported.filter(({ workload }) => !workload.startsWith(volumeWorkload("")));
        if (epochs.length === 0) return;
        const rows = await transaction.workloadOwnership.findMany({
            where: { workload: { in: epochs.map(({ workload }) => workload) } },
            select: { workload: true, serverId: true, epoch: true, movedFrom: true },
        });
        const stored = new Map(rows.map((row) => [row.workload, row]));
        // An Agent keeps the epochs it held: a database's that stopped streaming would come back each heartbeat, then be
        // dropped, and the Server's document would change each time.
        const gone = await goneDatabases(
            transaction,
            epochs.filter(({ workload }) => !stored.has(workload)).map(({ workload }) => workload),
        );
        for (const { workload, epoch, held } of epochs.filter(({ workload }) => !gone.has(workload))) {
            const row = stored.get(workload);
            if (held && (!row || epoch > row.epoch)) {
                const movedFrom = row && row.serverId !== serverId ? row.serverId : (row?.movedFrom ?? null);
                await transaction.workloadOwnership.upsert({
                    where: { workload },
                    create: { workload, serverId, epoch },
                    update: { serverId, epoch, movedFrom },
                });
            } else if (!held && row?.movedFrom === serverId && epoch >= row.epoch) {
                await transaction.workloadOwnership.update({ where: { workload }, data: { movedFrom: null } });
            }
        }
    }
}

/**
 * A Server speaks only for the Cron jobs, databases and Volumes of its own Compute, the only ones its Agent is ever
 * given. An Agent keeps the epochs of those deleted since, which are nobody's.
 */
async function ownEpochs(transaction: Transaction, serverId: string, reported: AgentLeaseReport["epochs"]) {
    const epochs = reported.filter(({ epoch }) => epoch <= HIGHEST_REPORTED);
    if (epochs.length === 0) return [];
    const { computeId } = await transaction.computeNode.findUniqueOrThrow({
        where: { id: serverId },
        select: { computeId: true },
    });
    const named = (prefix: string) =>
        epochs.flatMap(({ workload }) => (workload.startsWith(prefix) ? [workload.slice(prefix.length)] : []));
    const ofCompute = { environment: { computeId } };
    const handles = named(volumeWorkload(""));
    const [jobs, databases, volumes, returned] = await Promise.all([
        transaction.appCronJob.findMany({
            where: { id: { in: named(cronWorkload("")) }, app: ofCompute },
            select: { id: true },
        }),
        transaction.app.findMany({
            where: { id: { in: named(postgresWorkload("")) }, ...ofCompute },
            select: { id: true },
        }),
        transaction.appVolume.findMany({
            where: { handle: { in: handles }, app: ofCompute },
            select: { handle: true },
        }),
        transaction.returnedVolume.findMany({
            where: { handle: { in: handles }, server: { computeId } },
            select: { handle: true },
        }),
    ]);
    const own = new Set([
        ...jobs.map(({ id }) => cronWorkload(id)),
        ...databases.map(({ id }) => postgresWorkload(id)),
        ...[...volumes, ...returned].map(({ handle }) => volumeWorkload(handle)),
    ]);
    return epochs.filter(({ workload }) => own.has(workload));
}

/** As volume-relocation.service.ts `reconcileOwnership` keeps them: a PostgreSQL App on a Continuous schedule. */
async function goneDatabases(transaction: Transaction, workloads: string[]): Promise<Set<string>> {
    const databases = workloads.filter((workload) => workload.startsWith(postgresWorkload("")));
    if (databases.length === 0) return new Set();
    const apps = await transaction.app.findMany({
        where: {
            id: { in: databases.map((workload) => workload.slice(postgresWorkload("").length)) },
            appType: "POSTGRES",
            deletionStatus: null,
            backupPolicies: { some: { kind: "POSTGRES_PHYSICAL", enabled: true, deletedAt: null } },
        },
        select: { id: true },
    });
    const streaming = new Set(apps.map(({ id }) => postgresWorkload(id)));
    return new Set(databases.filter((workload) => !streaming.has(workload)));
}

const serverLeaseService = new ServerLeaseService();
export default serverLeaseService;

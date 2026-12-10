import { performance } from "node:perf_hooks";
import type { Prisma } from "@prisma/client";
import type { AgentLeaseReport, AgentOwnershipEpoch } from "@/shared/agent-protocol/v1/runtime";
import dataAccess from "../adapters/db.client";
import { serverConnected } from "../compute/server-connection.utils";
import controlPlaneRestoreService from "./control-plane-restore.service";
import {
    HEARTBEAT_FRESH_MS,
    type LossEvidence,
    type LossMember,
    type LossVerdict,
    leaseContactsZodModel,
    serverLossVerdict,
} from "./server-loss.utils";
import workloadDesiredService from "./workload-desired.service";
import { postgresWorkload, volumeWorkload } from "./workload-ownership.utils";
import { isEmptyWorkloads } from "./workload-plan.utils";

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
     * A heartbeat sent over 30 s ago, or before the one that renewed last, renews nothing: its contacts would stand for
     * a time they do not cover.
     */
    async renew(transaction: Transaction, serverId: string, lease: AgentLeaseReport, sentAt: Date): Promise<boolean> {
        const [clock] = await transaction.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
        if (!clock) throw new Error("The database's clock did not answer.");
        const now = clock.now.getTime();
        const stored = await transaction.serverLease.findUnique({ where: { serverId }, select: { sentAt: true } });
        if (now - sentAt.getTime() > HEARTBEAT_FRESH_MS || (stored?.sentAt && stored.sentAt > sentAt)) {
            if (!this.stale.has(serverId))
                console.warn(
                    `[Runtime] Server ${serverId}'s heartbeat was sent at ${sentAt.toISOString()}, too long before it arrived or before the last one; it renews nothing. Check the Server's clock and its connection.`,
                );
            this.stale.add(serverId);
            return false;
        }
        this.stale.delete(serverId);
        const data = {
            renewedAt: clock.now,
            sentAt,
            watchingSince: new Date(now - lease.watchingMs),
            contacts: lease.contacts.map(({ server, ageMs }) => ({
                server,
                at: ageMs === null ? null : new Date(now - ageMs).toISOString(),
            })),
            epochs: lease.epochs,
        };
        await transaction.serverLease.upsert({ where: { serverId }, create: { serverId, ...data }, update: data });
        await this.adoptEpochs(transaction, serverId, lease.epochs);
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
        const held = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { compute: { select: { restoreHeldSince: true } } },
        });
        if (held?.compute.restoreHeldSince) return { revision: null, epochs: [] };
        const [desired, server] = await Promise.all([
            workloadDesiredService.desiredFor(serverId),
            dataAccess.client.computeNode.findUnique({
                where: { id: serverId },
                select: { workloadsAppliedRevision: true },
            }),
        ]);
        const none = !server?.workloadsAppliedRevision && isEmptyWorkloads(desired.document);
        return { revision: none ? null : desired.revision, epochs: desired.document.ownership };
    }

    async verdict(lostServerId: string, context: LossContext): Promise<LossVerdict> {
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
            ...servers.filter((server) => server.roles.includes("general")).map(({ id }) => id),
        ]);
        memberIds.delete(lostServerId);
        const rows = new Map(servers.map((server) => [server.id, server]));
        const members = [...memberIds].map((id) => lossMember(id, rows.get(id), lostServerId, now));
        const since = context.observingSince;
        const allRenewedSince = servers.every((server) => !!server.lease && server.lease.renewedAt >= since);
        return serverLossVerdict({
            ...context,
            t0,
            now,
            allRenewedSince,
            monotonic: { observedMs: this.firstObserved(lostServerId, t0), nowMs: performance.now() },
            members,
        });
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
        const behind = await transaction.computeNode.updateMany({
            where: { id: serverId, workloadsGeneration: { lt: generation } },
            data: { workloadsGeneration: generation, workloadsContent: null },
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
        // An Agent keeps the epochs it held: a deleted Cron job's or database's would come back each heartbeat, then be
        // dropped, and the Server's document would change each time.
        const gone = await goneWorkloads(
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

async function goneWorkloads(transaction: Transaction, workloads: string[]): Promise<Set<string>> {
    const cron = await goneCronJobs(transaction, workloads);
    return new Set([...cron, ...(await goneDatabases(transaction, workloads))]);
}

async function goneCronJobs(transaction: Transaction, workloads: string[]): Promise<string[]> {
    const cron = workloads.filter((workload) => workload.startsWith("cron:"));
    if (cron.length === 0) return [];
    const jobs = await transaction.appCronJob.findMany({
        where: { id: { in: cron.map((workload) => workload.slice("cron:".length)) } },
        select: { id: true },
    });
    const existing = new Set(jobs.map(({ id }) => `cron:${id}`));
    return cron.filter((workload) => !existing.has(workload));
}

/** As volume-relocation.service.ts `reconcileOwnership` keeps them: a PostgreSQL App on a Continuous schedule. */
async function goneDatabases(transaction: Transaction, workloads: string[]): Promise<string[]> {
    const databases = workloads.filter((workload) => workload.startsWith(postgresWorkload("")));
    if (databases.length === 0) return [];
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
    return databases.filter((workload) => !streaming.has(workload));
}

const serverLeaseService = new ServerLeaseService();
export default serverLeaseService;

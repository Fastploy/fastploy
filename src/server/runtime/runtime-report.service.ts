import type { Prisma } from "@prisma/client";
import type { AgentContainerStatus, AgentRuntimeReport } from "@/shared/agent-protocol/v1/runtime";
import dataAccess from "../adapters/db.client";
import appJobRunService from "../jobs/app-job-run.service";
import { MAX_SIGNALLED_REPLICAS, replicaSignal } from "../signals/replica.signal";
import { liveChanges } from "../utils/live-changes.utils";
import netConfigService from "./net-config.service";
import {
    lostColumns,
    type ObservedReplica,
    observedColumns,
    type ReplicaEvent,
    replicaEvents,
} from "./runtime-report.utils";

type CronRunsRecorded = Awaited<ReturnType<typeof appJobRunService.recordCronRuns>>;

import serverLeaseService from "./server-lease.service";

type Transaction = Prisma.TransactionClient;
type LeaseRenewal = Awaited<ReturnType<typeof serverLeaseService.answer>>;
type Cursor = {
    epoch: string;
    sequence: bigint;
    digest: string | null;
    snapshotWanted: boolean;
    workloadsRevision: string | null;
};

type RuntimeReportOutcome =
    | { status: 200; sequence: number; snapshot: boolean; lease: LeaseRenewal | null }
    | { status: 409; error: string }
    | { status: 400; error: string };

type ReplicaRow = ObservedReplica & { id: string; appId: string };

const OBSERVED = {
    id: true,
    appId: true,
    phase: true,
    ready: true,
    restarts: true,
    crashes: true,
    startedAt: true,
    readySince: true,
    servedSince: true,
    lastExitCode: true,
    lastExitSignal: true,
    lastExitOomKilled: true,
    lastExitAt: true,
    lastExitOutput: true,
    message: true,
    ports: true,
    address: true,
} as const;

/** Never reported yet, stopped and removed on purpose, or lost already. */
const NOT_OBSERVED = ["PENDING", "STOPPED", "LOST"];

class Changes {
    readonly rows = new Map<string, ReplicaRow>();
    readonly changed = new Map<string, { columns: ObservedReplica; observedAt: Date }>();
    readonly events: Prisma.AppEventCreateManyInput[] = [];

    constructor(
        private readonly serverId: string,
        private readonly subnet: string | null,
        rows: ReplicaRow[],
    ) {
        for (const row of rows) this.rows.set(row.id, row);
    }

    observeContainer(id: string, container: AgentContainerStatus | null, at: Date) {
        this.observe(id, (previous) => observedColumns(container, previous, this.subnet), at);
    }

    /** A Replica without a row is not this Server's. */
    observe(id: string, columns: (previous: ObservedReplica) => ObservedReplica, at: Date) {
        const row = this.rows.get(id);
        if (!row) return;
        const next = columns(row);
        for (const event of replicaEvents(row, next)) this.event(row, event, at);
        this.rows.set(id, { ...row, ...next });
        this.changed.set(id, { columns: next, observedAt: at });
    }

    private event(row: ReplicaRow, { reason, message }: ReplicaEvent, at: Date) {
        this.events.push({ appId: row.appId, replicaId: row.id, serverId: this.serverId, reason, message, at });
    }

    async write(transaction: Transaction) {
        for (const [id, { columns, observedAt }] of this.changed) {
            await transaction.replica.update({ where: { id }, data: { ...columns, observedAt } });
        }
        if (this.events.length) await transaction.appEvent.createMany({ data: this.events });
    }
}

function inconsistency(report: AgentRuntimeReport): string | undefined {
    const { kind, events, containers, sequence, lease } = report;
    if ((kind === "heartbeat") !== (lease !== null)) return "A heartbeat carries its lease, and only a heartbeat does.";
    if (kind !== "heartbeat" && report.cronRuns.length) return "Only a heartbeat carries the runs of Cron jobs.";
    if (kind !== "events") return events.length ? "Only an events report carries events." : undefined;
    if (containers.length) return "An events report carries no containers.";
    if (!events.length) return "An events report carries at least one event.";
    const ordered = events.every(
        (event, index) => index === 0 || event.sequence === (events[index - 1]?.sequence ?? 0) + 1,
    );
    if (!ordered || events.at(-1)?.sequence !== sequence) return "The events are not consecutive up to the sequence.";
    return undefined;
}

/**
 * Each report applies in one transaction that holds the Server's `ServerEventCursor` row, so two API instances apply
 * one Server's reports one after the other. Events apply only when they follow the stored sequence of the stored epoch.
 */
class RuntimeReportService {
    async record(serverId: string, report: AgentRuntimeReport): Promise<RuntimeReportOutcome> {
        const problem = inconsistency(report);
        if (problem) return { status: 400, error: problem };
        const { outcome, changed, runs, renewed, revised } = await dataAccess.client.$transaction(
            async (transaction) => {
                const cursor = await this.lockCursor(transaction, serverId);
                const applied = await this.apply(transaction, serverId, cursor, report);
                return { ...applied, revised: report.revisions.workloads !== cursor.workloadsRevision };
            },
        );
        if (runs?.length)
            void appJobRunService.afterCronRuns(serverId, runs).catch((error: unknown) => {
                console.warn(`[Runtime] The runs of Cron jobs Server ${serverId} reported were not completed:`, error);
            });
        // Until the other Servers have a Cron run's address, they drop its connections to their containers.
        const networkChanged = runs?.some(({ network }) => network) ?? false;
        // A heartbeat that renewed nothing, as one held up too long, answers none.
        if (outcome.status === 200 && renewed) outcome.lease = await serverLeaseService.answer(serverId);
        if (changed.length || (revised && outcome.status === 200)) await this.announce(serverId, changed, revised);
        if (changed.length || networkChanged)
            await netConfigService.publishForServer(serverId).catch((error: unknown) => {
                console.warn(`[Runtime] The network document of Server ${serverId} was not published:`, error);
            });
        return outcome;
    }

    private async lockCursor(transaction: Transaction, serverId: string): Promise<Cursor> {
        await transaction.$executeRaw`
            INSERT INTO "server_event_cursor" ("serverId", "epoch", "sequence", "updatedAt")
            VALUES (${serverId}, '', 0, now()) ON CONFLICT ("serverId") DO NOTHING`;
        const [cursor] = await transaction.$queryRaw<Cursor[]>`
            SELECT "epoch", "sequence", "digest", "snapshotWanted", "workloadsRevision" FROM "server_event_cursor"
            WHERE "serverId" = ${serverId} FOR UPDATE`;
        if (!cursor) throw new Error(`The event cursor of Server ${serverId} is missing.`);
        return cursor;
    }

    private apply(
        transaction: Transaction,
        serverId: string,
        cursor: Cursor,
        report: AgentRuntimeReport,
    ): Promise<{ outcome: RuntimeReportOutcome; changed: string[]; runs?: CronRunsRecorded; renewed?: boolean }> {
        if (report.kind === "snapshot") return this.snapshot(transaction, serverId, report);
        if (report.epoch !== cursor.epoch) {
            const error = "The control plane holds another epoch of this Server's events. Send a snapshot.";
            return Promise.resolve({ outcome: { status: 409 as const, error }, changed: [] });
        }
        if (report.kind === "heartbeat") return this.heartbeat(transaction, serverId, cursor, report);
        return this.events(transaction, serverId, cursor, report);
    }

    private async events(transaction: Transaction, serverId: string, cursor: Cursor, report: AgentRuntimeReport) {
        const stored = Number(cursor.sequence);
        const first = report.events[0]?.sequence ?? 0;
        if (first > stored + 1) {
            const error = `The events start at ${first}, after a gap from ${stored}. Send a snapshot.`;
            return { outcome: { status: 409 as const, error }, changed: [] };
        }
        const fresh = report.events.filter((event) => event.sequence > stored);
        if (!fresh.length) {
            // Sent again after its answer was lost: it changes nothing.
            return { outcome: this.answer(stored, cursor.snapshotWanted), changed: [] };
        }
        const changes = await this.changesOf(
            transaction,
            serverId,
            fresh.map((event) => event.replica),
        );
        for (const event of fresh) changes.observeContainer(event.replica, event.container, new Date(event.at));
        await changes.write(transaction);
        await this.saveCursor(transaction, serverId, report, { sequence: report.sequence, digest: report.digest });
        return { outcome: this.answer(report.sequence, cursor.snapshotWanted), changed: [...changes.changed.keys()] };
    }

    private async snapshot(transaction: Transaction, serverId: string, report: AgentRuntimeReport) {
        const changes = await this.changesOf(transaction, serverId);
        const at = new Date(report.sentAt);
        const held = new Set(report.containers.map((container) => container.id));
        for (const container of report.containers) changes.observeContainer(container.id, container, at);
        for (const row of changes.rows.values()) {
            if (!held.has(row.id) && !NOT_OBSERVED.includes(row.phase)) changes.observe(row.id, lostColumns, at);
        }
        await changes.write(transaction);
        await this.saveCursor(transaction, serverId, report, {
            epoch: report.epoch,
            sequence: report.sequence,
            digest: report.digest,
            snapshotWanted: false,
        });
        return { outcome: this.answer(report.sequence, false), changed: [...changes.changed.keys()] };
    }

    private async heartbeat(transaction: Transaction, serverId: string, cursor: Cursor, report: AgentRuntimeReport) {
        const stored = Number(cursor.sequence);
        if (report.sequence < stored) {
            const error = `The heartbeat names sequence ${report.sequence}, before the stored ${stored}. Send a snapshot.`;
            return { outcome: { status: 409 as const, error }, changed: [] };
        }
        // A later sequence has events on their way; at the stored one the digests must agree.
        const snapshotWanted = cursor.snapshotWanted || (report.sequence === stored && report.digest !== cursor.digest);
        await this.saveCursor(transaction, serverId, report, { snapshotWanted, heartbeatAt: new Date() });
        const renewed =
            !!report.lease &&
            (await serverLeaseService.renew(transaction, serverId, report.lease, new Date(report.sentAt)));
        // The Agent forgets the runs it sent once this answer says the heartbeat was taken.
        const runs = await appJobRunService.recordCronRuns(transaction, serverId, report.cronRuns);
        return { outcome: this.answer(stored, snapshotWanted), changed: [], runs, renewed };
    }

    private answer(sequence: number, snapshot: boolean): RuntimeReportOutcome {
        return { status: 200, sequence, snapshot, lease: null };
    }

    private async changesOf(transaction: Transaction, serverId: string, ids?: string[]): Promise<Changes> {
        const { containerSubnet } = await transaction.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { containerSubnet: true },
        });
        const rows = await transaction.replica.findMany({
            where: { serverId, ...(ids ? { id: { in: [...new Set(ids)] } } : {}) },
            select: OBSERVED,
        });
        return new Changes(serverId, containerSubnet, rows);
    }

    private async saveCursor(
        transaction: Transaction,
        serverId: string,
        report: AgentRuntimeReport,
        data: Prisma.ServerEventCursorUpdateInput,
    ) {
        await transaction.serverEventCursor.update({
            where: { serverId },
            data: {
                ...data,
                workloadsRevision: report.revisions.workloads,
                runtimeHealthy: report.healthy,
                memoryPressure: report.pressure.memory,
                diskPressure: report.pressure.disk,
                pidPressure: report.pressure.pids,
            },
        });
    }

    /** Another document applied lets every rollout go on that waited for it on this Server, changed Replicas or not. */
    private async announce(serverId: string, replicaIds: string[], revised: boolean) {
        await replicaSignal.publish({
            serverId,
            replicaIds: replicaIds.slice(0, MAX_SIGNALLED_REPLICAS),
            complete: !revised && replicaIds.length <= MAX_SIGNALLED_REPLICAS,
        });
        if (replicaIds.length === 0) return;
        const apps = await dataAccess.client.replica.findMany({
            where: { id: { in: replicaIds } },
            select: { appId: true },
            distinct: ["appId"],
        });
        for (const { appId } of apps) liveChanges.publish({ topic: "app", id: appId });
    }
}

export default new RuntimeReportService();

import type { Prisma } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import runtimeAlertsService, { type LostServer, type UnplacedApp } from "@/server/alerts/runtime-alerts.service";
import entranceService from "@/server/compute/entrance.service";
import { handshakeAgesOf } from "@/server/compute/server-mesh.service";
import serverReachabilityService from "@/server/compute/server-reachability.service";
import cronJobPlacementService from "@/server/runtime/cron-job-placement.service";
import drainService, { type LostReplicas } from "@/server/runtime/drain.service";
import endpointsPort from "@/server/runtime/endpoints.port";
import {
    type Calm,
    declaredLost,
    type HealthFacts,
    type Hold,
    hasReturned,
    judgeCompute,
    latestContacts,
    latestHandshakes,
    lossSignals,
} from "@/server/runtime/server-health.utils";
import volumeRelocationService from "@/server/runtime/volume-relocation.service";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import { databaseNow } from "@/server/utils/database-now.utils";
import { liveChanges } from "@/server/utils/live-changes.utils";
import runtimeReconcilerService from "./runtime-reconciler.service";
import scheduleService from "./schedule.service";

/** The outside probe of a lost Server runs again after this long. */
const OUTSIDE_PROBE_EVERY_MS = 30_000;
/** An App that cannot leave a lost Server opens an Alert this long after the loss: most start elsewhere at once. */
const UNPLACED_AFTER_MS = 30_000;

/**
 * Including one being removed or whose removal failed, whose Cron jobs leave it only by the lease rule once it is lost.
 */
const JUDGED_STATUSES = ["ACTIVE", "OFFLINE", "DECOMMISSIONING", "ERROR"];

const SERVER_FACTS = {
    id: true,
    name: true,
    computeId: true,
    lostAt: true,
    // A Server holds at most one open session.
    agentSessions: { orderBy: { connectedAt: "desc" }, select: { closedAt: true }, take: 1 },
    eventCursor: { select: { heartbeatAt: true, workloadsRevision: true, snapshotWanted: true } },
    lease: { select: { contacts: true, renewedAt: true } },
    meshReport: true,
    meshReportedAt: true,
} satisfies Prisma.ComputeNodeSelect;
type ServerRow = Prisma.ComputeNodeGetPayload<{ select: typeof SERVER_FACTS }>;

const sessionOpen = (row: ServerRow) => row.agentSessions[0]?.closedAt === null;

function healthFacts(row: ServerRow, contacts: Map<string, Date>): HealthFacts {
    return {
        id: row.id,
        sessionOpen: sessionOpen(row),
        heartbeatAt: row.eventCursor?.heartbeatAt ?? null,
        sessionClosedAt: row.agentSessions[0]?.closedAt ?? null,
        peerContactAt: contacts.get(row.id) ?? null,
    };
}

/** The latest of the events nothing is declared lost within 60 s of. */
function latestCalm(events: (Calm | undefined)[]): Calm {
    const known = events.filter((event): event is Calm => !!event);
    return known.reduce((latest, event) => (event.at > latest.at ? event : latest));
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** One that fits nowhere is said only once. */
async function recordEvents(result: LostReplicas, names: Map<string, string>, newly: Set<string>) {
    const name = (id: string) => names.get(id) ?? "Its Server";
    const at = new Date();
    const events: Prisma.AppEventCreateManyInput[] = [
        ...result.replaced.map(({ replicaId, appId, serverId, replacementId, to }) => ({
            appId,
            replicaId,
            serverId,
            reason: "SERVER_LOST",
            message: `${name(serverId)} stopped responding, so Replica ${replacementId} starts on ${name(to)} in its place.`,
            at,
        })),
        ...result.stopped.map(({ replicaId, appId, serverId }) => ({
            appId,
            replicaId,
            serverId,
            reason: "SERVER_LOST",
            message: `${name(serverId)} stopped responding, so this Replica stopped there.`,
            at,
        })),
        ...result.stuck
            .filter(({ pinned, serverId }) => !pinned && newly.has(serverId))
            .map(({ replicaId, appId, serverId, detail }) => ({
                appId,
                replicaId,
                serverId,
                reason: "SERVER_LOST",
                message: `Its Server stopped responding, and it can't start on another one yet. ${detail}`.trim(),
                at,
            })),
    ];
    if (events.length > 0) await dataAccess.client.appEvent.createMany({ data: events });
}

/**
 * A lost Server leaves every endpoint and the Compute's DNS at once, and its stateless Replicas start on other Servers;
 * it is back once it applied the document that no longer holds them. Once all three signals confirm the loss, an App
 * that cannot leave it by itself opens an Alert and is offered "Restore on another Server", and its Cron jobs and
 * Continuous PostgreSQL databases move by the lease rule. What it remembers lives in the one worker that runs it; a new
 * worker starts observing again.
 */
export class ServerHealthService {
    /** A spec gives an earlier start, as of a worker that watched for a while. */
    constructor(private observingSince?: Date) {}

    /** On the database's clock. */
    private readonly massSeenAt = new Map<string, Date>();
    /** So a change is logged once. */
    private readonly held = new Map<string, Hold | undefined>();
    /** Logged once each. */
    private readonly partitioned = new Set<string>();
    /** On the database's clock. */
    private readonly outside = new Map<string, { at: Date; answered: boolean }>();
    /** By Compute, the Apps its last replacement found no Server for; none until this worker replaced there. */
    private readonly unplaced = new Map<string, UnplacedApp[]>();

    configure() {
        scheduleService.scheduleJob("server-health", "*/5 * * * * *", () => this.tick(), 60_000);
    }

    /** The Alerts of Apps stuck on lost Servers follow the Computes judged. */
    async tick(): Promise<void> {
        const now = await databaseNow();
        this.observingSince ??= now;
        const gatewayStartedAt = await this.gatewayStartedAt();
        const computes = await dataAccess.client.compute.findMany({
            // A Compute held after a restore of the control plane is not judged: its rows are older than its Servers.
            where: { generation: 2, status: { in: ["READY", "UNREACHABLE"] }, restoreHeldSince: null },
            select: { id: true, nodes: { where: { status: { in: JUDGED_STATUSES } }, select: SERVER_FACTS } },
        });
        const lost: LostServer[] = [];
        const judged = new Set<string>();
        const waits = new Map<string, string>();
        for (const compute of computes) {
            try {
                lost.push(...(await this.judge(compute.id, compute.nodes, { now, gatewayStartedAt, waits })));
                // Until its first replacement, this worker does not know which of the Compute's Apps have no Server.
                if (this.unplaced.has(compute.id)) judged.add(compute.id);
            } catch (error) {
                console.error(`[Server health] The Servers of Compute ${compute.id} were not judged.`, error);
            }
        }
        const unplaced = [...judged]
            .flatMap((computeId) => this.unplaced.get(computeId) ?? [])
            .filter(({ lostAt }) => now.getTime() - lostAt.getTime() >= UNPLACED_AFTER_MS);
        await runtimeAlertsService.checkLostServers(lost, judged, waits, unplaced);
    }

    /**
     * Answers its lost Servers all three signals declare gone; a hold stops new losses and moves, not the Alerts of
     * earlier ones. `waits` gains why each database that did not move waits.
     */
    private async judge(
        computeId: string,
        rows: ServerRow[],
        pass: { now: Date; gatewayStartedAt: Date | undefined; waits: Map<string, string> },
    ) {
        const { now, gatewayStartedAt } = pass;
        const observingSince = this.observingSince ?? now;
        const contacts = latestContacts(rows.flatMap((row) => (row.lease ? [{ serverId: row.id, ...row.lease }] : [])));
        const massSeenAt = this.massSeenAt.get(computeId);
        const calm = latestCalm([
            { at: observingSince, hold: "OBSERVING" },
            gatewayStartedAt && { at: gatewayStartedAt, hold: "GATEWAY_RESTART" },
            massSeenAt && { at: massSeenAt, hold: "MASS_SUSPICION" },
        ]);
        const health = judgeCompute(
            rows.map((row) => healthFacts(row, contacts)),
            now,
            observingSince,
            calm,
        );
        if (health.massSuspicion) this.massSeenAt.set(computeId, now);
        this.tell(computeId, rows, health.hold, health.partitioned);
        const newly = rows.filter((row) => health.lost.includes(row.id) && !row.lostAt);
        for (const row of newly) row.lostAt = await this.declare(row, now);
        const returned = await this.returned(rows);
        const gone = rows.filter((row) => row.lostAt && !sessionOpen(row) && !returned.includes(row));
        const changed = newly.length > 0 || returned.length > 0;
        if (!health.hold && gone.length > 0) await this.replace(computeId, gone, newly, changed);
        else if (changed) await this.endpointsMoved(computeId);
        if (!health.hold && gone.length === 0) this.unplaced.set(computeId, []);
        const disturbed = [gatewayStartedAt, massSeenAt].filter((at): at is Date => !!at);
        const confirmed = await this.declaredLost(gone, rows, now, disturbed);
        if (!health.hold) await this.takeOver(confirmed, pass.waits);
        return confirmed;
    }

    /**
     * The lease rule: the three signals, no disturbance, the wait, every other Server's word. `waits` gains why each
     * database that did not move waits.
     */
    private async takeOver(servers: LostServer[], waits: Map<string, string>) {
        for (const [appId, why] of await volumeRelocationService.relocateLost(servers)) waits.set(appId, why);
        const owned = (serverId: string) =>
            dataAccess.client.workloadOwnership.count({ where: { serverId, workload: { startsWith: "cron:" } } });
        for (const server of servers) {
            const before = await owned(server.id);
            if (before === 0) continue;
            const { signals, disturbed, observingSince } = server;
            await cronJobPlacementService.takeOverFromLost(server.id, { signals, disturbed, observingSince });
            const moved = before - (await owned(server.id));
            if (moved > 0)
                console.warn(
                    `[Server health] ${plural(moved, "Cron job")} of ${server.name} moved to other Servers, which confirmed it stopped them.`,
                );
        }
    }

    private tell(computeId: string, rows: ServerRow[], hold: Hold | undefined, partitioned: string[]) {
        if (this.held.get(computeId) !== hold) {
            this.held.set(computeId, hold);
            if (hold && hold !== "OBSERVING")
                console.warn(`[Server health] Compute ${computeId}: nothing is declared lost for now (${hold}).`);
        }
        for (const row of rows) {
            const reached = partitioned.includes(row.id);
            if (reached && !this.partitioned.has(row.id))
                console.warn(
                    `[Server health] ${row.name} is quiet to Fastploy but its peers still reach it; nothing moves.`,
                );
            if (reached) this.partitioned.add(row.id);
            else this.partitioned.delete(row.id);
        }
    }

    /** Unless another pass did; answers when. */
    private async declare(row: ServerRow, now: Date): Promise<Date> {
        await dataAccess.client.computeNode.updateMany({ where: { id: row.id, lostAt: null }, data: { lostAt: now } });
        const heard = row.eventCursor?.heartbeatAt?.toISOString() ?? "never";
        console.warn(`[Server health] ${row.name} is lost: no session, last heartbeat ${heard}.`);
        return now;
    }

    /** Connected again, with their current workloads document applied and their rows in agreement with their Agent. */
    private async returned(rows: ServerRow[]): Promise<ServerRow[]> {
        const back: ServerRow[] = [];
        for (const row of rows) {
            if (!row.lostAt) continue;
            const { revision } = await workloadDesiredService.desiredFor(row.id);
            const returned = hasReturned({
                lostAt: row.lostAt,
                sessionOpen: sessionOpen(row),
                heartbeatAt: row.eventCursor?.heartbeatAt ?? null,
                appliedRevision: row.eventCursor?.workloadsRevision ?? null,
                desiredRevision: revision,
                snapshotWanted: row.eventCursor?.snapshotWanted ?? false,
            });
            if (!returned) continue;
            const { count } = await dataAccess.client.computeNode.updateMany({
                where: { id: row.id, lostAt: row.lostAt },
                data: { lostAt: null, lossConfirmedAt: null },
            });
            if (count === 0) continue;
            console.info(`[Server health] ${row.name} is back and applied its current workloads document.`);
            this.outside.delete(row.id);
            back.push(row);
        }
        return back;
    }

    private async replace(computeId: string, gone: ServerRow[], newly: ServerRow[], changed: boolean) {
        const result = await drainService.replaceLost(computeId, new Set(gone.map(({ id }) => id)));
        const names = new Map(
            (
                await dataAccess.client.computeNode.findMany({ where: { computeId }, select: { id: true, name: true } })
            ).map(({ id, name }) => [id, name]),
        );
        await recordEvents(result, names, new Set(newly.map(({ id }) => id)));
        this.unplaced.set(
            computeId,
            result.stuck.flatMap(({ pinned, appId, serverId, detail }) => {
                const lostAt = gone.find(({ id }) => id === serverId)?.lostAt;
                return pinned || !lostAt
                    ? []
                    : [{ appId, server: names.get(serverId) ?? "its Server", lostAt, detail }];
            }),
        );
        for (const appId of new Set(result.stopped.map(({ appId }) => appId))) {
            await runtimeReconcilerService.follow(appId);
        }
        const moved = result.replaced.length + result.stopped.length;
        if (moved > 0)
            console.warn(
                `[Server health] Compute ${computeId}: ${plural(result.replaced.length, "Replica")} replaced on other Servers, ${plural(result.stopped.length, "Replica")} stopped.`,
            );
        if (moved > 0 || changed) await this.endpointsMoved(computeId);
        for (const appId of new Set([...result.replaced, ...result.stopped].map(({ appId }) => appId)))
            liveChanges.publish({ topic: "app", id: appId });
    }

    private async endpointsMoved(computeId: string) {
        await endpointsPort.changed(computeId);
        await entranceService
            .publish(computeId)
            .catch((error: unknown) =>
                console.error(`[Server health] DNS of Compute ${computeId} not updated.`, error),
            );
        liveChanges.publish({ topic: "compute", id: computeId });
    }

    /**
     * No session, no handshake with a peer, and an outside probe since the loss that reached nothing. A gateway restart
     * or mass suspicion since its last renewal (T0) blocks moving its Cron jobs and databases.
     */
    private async declaredLost(gone: ServerRow[], rows: ServerRow[], now: Date, disturbances: Date[]) {
        if (gone.length === 0) return [];
        const handshakes = latestHandshakes(
            rows.map((row) => ({
                serverId: row.id,
                reportedAt: row.meshReportedAt,
                ages: handshakeAgesOf(row.meshReport),
            })),
        );
        const confirmed: LostServer[] = [];
        for (const row of gone) {
            const answered = await this.probeOutside(row, now);
            const signals = lossSignals({ sessionOpen: false, handshakeAt: handshakes.get(row.id) }, answered, now);
            if (!declaredLost(signals) || !row.lostAt) continue;
            await this.confirm(row);
            const t0 = row.lease?.renewedAt ?? row.lostAt;
            confirmed.push({
                id: row.id,
                name: row.name,
                lostAt: row.lostAt,
                signals,
                disturbed: disturbances.some((at) => at >= t0),
                observingSince: this.observingSince ?? now,
            });
        }
        return confirmed;
    }

    /** Its Apps are then offered Restore on another Server. */
    private async confirm(row: ServerRow) {
        const { count } = await dataAccess.client.computeNode.updateMany({
            where: { id: row.id, lostAt: { not: null }, lossConfirmedAt: null },
            data: { lossConfirmedAt: new Date() },
        });
        if (count === 0) return;
        console.warn(`[Server health] ${row.name} is confirmed gone by all three signals.`);
        liveChanges.publish({ topic: "compute", id: row.computeId });
    }

    /** Probes again once the last answer is 30 s old or predates the loss. */
    private async probeOutside(row: ServerRow, now: Date): Promise<boolean> {
        const last = this.outside.get(row.id);
        const stale =
            !last ||
            (row.lostAt && last.at < row.lostAt) ||
            now.getTime() - last.at.getTime() >= OUTSIDE_PROBE_EVERY_MS;
        if (!stale) return last.answered;
        const answered = await serverReachabilityService.answersOutside(row.id);
        this.outside.set(row.id, { at: now, answered });
        return answered;
    }

    /** The first session it ever opened, on the database's clock. */
    private async gatewayStartedAt(): Promise<Date | undefined> {
        const instances = await dataAccess.client.agentSession.groupBy({
            by: ["gatewayInstance"],
            _min: { connectedAt: true },
        });
        const starts = instances.flatMap(({ _min }) => (_min.connectedAt ? [_min.connectedAt.getTime()] : []));
        return starts.length > 0 ? new Date(Math.max(...starts)) : undefined;
    }
}

const serverHealthService = new ServerHealthService();
export default serverHealthService;

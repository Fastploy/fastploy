import type { AlertKind, Prisma } from "@prisma/client";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import dataAccess from "../adapters/db.client";
import { offlineJudged, serverOffline } from "../compute/server-connection.utils";
import { FIREWALL_EVIDENCE, firewallWorks } from "../compute/server-firewall.utils";
import { type RolloutFacts, replicaProblems } from "../runtime/rollout-decide.utils";
import { startupSeconds } from "../runtime/runtime-spec.utils";
import serverLeaseService from "../runtime/server-lease.service";
import type { FenceableKind, LossEvidence } from "../runtime/server-loss.utils";
import { OPEN_PHASES } from "../runtime/volume-relocation.utils";
import { volumeWorkHolds } from "../runtime/volume-work-holds.utils";
import workloadDesiredService from "../runtime/workload-desired.service";
import { eachApart } from "../utils/pass.utils";
import alertService, { type AlertInput, appSubjectName } from "./alert.service";
import {
    notRunningDetail,
    offlineDetail,
    type ReplicaProblem,
    replicaAlertKinds,
    STAYS_SHORT_OF_DISK,
    type StaysBecause,
    serverAlert,
    serverHealthDetail,
    stuckOnLostServerDetail,
} from "./runtime-alerts.utils";

/** A Replica's problem opens an Alert once the Replica is this old: a slow start or pull may still clear. */
const REPLICA_ALERT_AFTER_MS = 2 * 60_000;
const NOT_RUNNING_AFTER_MS = 5 * 60_000;
/**
 * An Agent short of disk removes unused images, which it looks for every 5 minutes (`housekeeping.go`): only a Server
 * still short after two of those passes needs someone.
 */
const DISK_SHORT_AFTER_MS = 10 * 60_000;
const REPLICA_KINDS: AlertKind[] = ["REPLICA_CRASH_LOOP", "REPLICA_OUT_OF_MEMORY", "IMAGE_PULL_FAILED"];

const replicaSelect = {
    id: true,
    serverId: true,
    desiredState: true,
    phase: true,
    ready: true,
    restarts: true,
    crashes: true,
    startedAt: true,
    readySince: true,
    lastExitCode: true,
    lastExitOomKilled: true,
    lastExitAt: true,
    lastExitOutput: true,
    message: true,
    createdAt: true,
    server: { select: { name: true, eventCursor: { select: { heartbeatAt: true, runtimeHealthy: true } } } },
} satisfies Prisma.ReplicaSelect;

const runningAppSelect = {
    id: true,
    name: true,
    projectId: true,
    environmentId: true,
    project: { select: { name: true, organizationId: true } },
    environment: { select: { name: true, computeId: true } },
    rollouts: {
        orderBy: { startedAt: "desc" },
        take: 1,
        select: {
            deploymentId: true,
            replicas: true,
            startedAt: true,
            acceptedAt: true,
            endedAt: true,
            minReadySeconds: true,
            progressDeadlineSeconds: true,
            deployment: { select: { image: true, buildJobName: true } },
        },
    },
    replicaRows: {
        where: { role: "APP", desiredState: { not: "STOP" }, phase: { notIn: ["STOPPED", "LOST"] } },
        select: replicaSelect,
        orderBy: { id: "asc" },
    },
} satisfies Prisma.AppSelect;

type RunningApp = Prisma.AppGetPayload<{ select: typeof runningAppSelect }>;

const alertAppSelect = {
    id: true,
    name: true,
    projectId: true,
    environmentId: true,
    project: { select: { name: true, organizationId: true } },
    environment: { select: { name: true, computeId: true } },
} satisfies Prisma.AppSelect;
type AlertApp = Prisma.AppGetPayload<{ select: typeof alertAppSelect }>;

/** Lost once all three failure-detector signals say it is gone. */
export type LostServer = {
    id: string;
    name: string;
    lostAt: Date;
    signals: LossEvidence["signals"];
    /** A gateway restart or mass suspicion since its last renewal. */
    disturbed: boolean;
    /** On the database's clock. */
    observingSince: Date;
};

/** An App without data of its own that no other Server took, and why (placement.utils.ts). */
export type UnplacedApp = { appId: string; server: string; lostAt: Date; detail: string };

/** The fenceable workloads `workload_ownership` names: a Cron job by its ID, a Continuous PostgreSQL by its App's. */
const FENCEABLE: Record<FenceableKind, { prefix: string; words: "cron job" | "database" }> = {
    cron: { prefix: "cron:", words: "cron job" },
    postgres: { prefix: "postgres:", words: "database" },
};
type Rollout = RunningApp["rollouts"][number];

/** What a Server's restart takes at most; one away for longer may not come back. */
const RESTART_MS = 10 * 60_000;

/** As this process saw it. */
let notRunningSince = new Map<string, number>();
let diskShortSince = new Map<string, number>();

const suspect = ({ phase, lastExitAt }: RunningApp["replicaRows"][number], now: number) =>
    ["BACKOFF", "PULLING"].includes(phase) || (!!lastExitAt && now - lastExitAt.getTime() < 10 * 60_000);

function appAlert(app: AlertApp, kind: AlertKind, detail: string, tab: string): AlertInput {
    return {
        organizationId: app.project.organizationId,
        kind,
        subjectId: app.id,
        subjectName: appSubjectName(app.name, app),
        path: appPath({ projectId: app.projectId, environmentId: app.environmentId, appId: app.id, tab }),
        detail,
        appId: app.id,
        computeId: app.environment.computeId,
    };
}

/** Its Agent checks in from the install's first steps on, minutes before the install starts what runs its Apps. */
const INSTALL_MS = 10 * 60_000;
const installing = (createdAt: Date, now: Date) => now.getTime() - createdAt.getTime() < INSTALL_MS;

/** Nothing here reads a Compute. */
class RuntimeAlertsService {
    /** Nothing is judged before `offlineJudged`, or every Server would read offline and the Alerts resolve. */
    async checkServers(now = new Date()): Promise<void> {
        if (!offlineJudged()) return;
        const servers = await dataAccess.client.computeNode.findMany({
            where: { status: "ACTIVE", cleanupTask: { is: null }, compute: { status: { not: "DECOMMISSIONING" } } },
            select: {
                id: true,
                name: true,
                lastSeenAt: true,
                createdAt: true,
                computeId: true,
                compute: { select: { name: true, organizationId: true } },
                agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
                eventCursor: {
                    select: {
                        heartbeatAt: true,
                        runtimeHealthy: true,
                        memoryPressure: true,
                        diskPressure: true,
                        pidPressure: true,
                    },
                },
            },
        });
        const isOffline = (server: (typeof servers)[number]) =>
            serverOffline(
                {
                    sessionOpen: server.agentSessions.length > 0,
                    heartbeatAt: server.eventCursor?.heartbeatAt,
                    lastSeenAt: server.lastSeenAt,
                },
                now,
            );
        const offline = servers.filter(isOffline);
        const online = servers.filter((server) => !isOffline(server));
        const othersOnline = (server: (typeof servers)[number]) =>
            online.some(({ id, computeId }) => computeId === server.computeId && id !== server.id);
        await alertService.reconcile(
            "SERVER_OFFLINE",
            offline.map((server) =>
                serverAlert(server, "SERVER_OFFLINE", offlineDetail(server.lastSeenAt, othersOnline(server))),
            ),
        );
        const unprotected = await this.unprotected(
            online.flatMap(({ id, eventCursor }) => (eventCursor?.runtimeHealthy === false ? [id] : [])),
        );
        const staysShort = await this.staysShortOfDisk(
            online.flatMap(({ id, eventCursor }) => (eventCursor?.diskPressure ? [id] : [])),
            now.getTime(),
        );
        const problems = online.flatMap((server) => {
            const detail =
                server.eventCursor &&
                serverHealthDetail({
                    ...server.eventCursor,
                    runtimeHealthy: installing(server.createdAt, now) ? null : server.eventCursor.runtimeHealthy,
                    firewallWorks: !unprotected.has(server.id),
                    diskPressure: staysShort.has(server.id),
                });
            return detail ? [serverAlert(server, "SERVER_UNHEALTHY", detail)] : [];
        });
        // An offline Server's own Alert says enough; its unhealthy one closes without a "Resolved" message.
        const wentOffline = new Set(offline.map(({ id }) => id));
        const superseded = (alert: { subjectId: string }) => wentOffline.has(alert.subjectId);
        await alertService.reconcile("SERVER_UNHEALTHY", problems, () => true, superseded);
    }

    /**
     * Those of the Servers short for longer than removing unused images takes. One whose open Alert says so already stays
     * among them when this process restarts and has not seen it short for long.
     */
    private async staysShortOfDisk(short: string[], now: number): Promise<Set<string>> {
        const open = await dataAccess.client.alert.findMany({
            where: {
                kind: "SERVER_UNHEALTHY",
                resolvedAt: null,
                subjectId: { in: short },
                detail: { contains: STAYS_SHORT_OF_DISK },
            },
            select: { subjectId: true },
        });
        const alerted = new Set(open.map(({ subjectId }) => subjectId));
        diskShortSince = new Map(short.map((id) => [id, diskShortSince.get(id) ?? now]));
        return new Set(
            short.filter((id) => alerted.has(id) || now - (diskShortSince.get(id) ?? now) >= DISK_SHORT_AFTER_MS),
        );
    }

    /** Those of the Servers whose firewall does not work. */
    private async unprotected(serverIds: string[]): Promise<Set<string>> {
        if (serverIds.length === 0) return new Set();
        const servers = await dataAccess.client.computeNode.findMany({
            where: { id: { in: serverIds } },
            select: { id: true, ...FIREWALL_EVIDENCE },
        });
        return new Set(servers.filter((server) => firewallWorks(server) === false).map(({ id }) => id));
    }

    /**
     * A volume App's or database's data never moves by itself; a Cron job or database stays when no Server that could
     * take it over could confirm the loss; any other App stays only while no Server takes it. `waits` says, by App, why
     * a database that relocates by itself has not yet. Computes not `judged` this time keep their Alerts as they are.
     */
    async checkLostServers(
        lost: LostServer[],
        judged: ReadonlySet<string>,
        waits: ReadonlyMap<string, string>,
        unplaced: readonly UnplacedApp[] = [],
    ): Promise<void> {
        const alerts = await this.unplaced(unplaced);
        const told = new Set<string>();
        const restarting = await this.restarting(lost.map(({ id }) => id));
        await eachApart(
            lost,
            1,
            ({ name }) => `[Alerts] The Apps stuck on ${name} were not judged.`,
            async (server) => {
                if (!restarting.has(server.id))
                    alerts.push(...(await this.stuckData(server, waits)), ...(await this.blockedMoves(server)));
                told.add(server.id);
            },
        );
        const untold = await dataAccess.client.computeNode.findMany({
            where: { id: { in: lost.flatMap(({ id }) => (told.has(id) ? [] : [id])) } },
            select: { computeId: true },
        });
        const unknown = new Set(untold.map(({ computeId }) => computeId));
        // An App has one Alert: its Replicas' reason comes before its Cron jobs'.
        const bySubject = new Map(alerts.toReversed().map((alert) => [alert.subjectId, alert]));
        await alertService.reconcile(
            "STUCK_ON_LOST_SERVER",
            [...bySubject.values()],
            ({ computeId }) => !!computeId && judged.has(computeId) && !unknown.has(computeId),
        );
    }

    /** Those Fastploy restarts for a system update, which come back by themselves. */
    private async restarting(serverIds: string[]): Promise<Set<string>> {
        if (serverIds.length === 0) return new Set();
        const steps = await dataAccess.client.systemUpdateStep.findMany({
            where: {
                nodeId: { in: serverIds },
                state: { in: ["RESTARTING", "CHECKING"] },
                phaseStartedAt: { gt: new Date(Date.now() - RESTART_MS) },
                run: { state: "RUNNING" },
            },
            select: { nodeId: true },
        });
        return new Set(steps.map(({ nodeId }) => nodeId));
    }

    /** A preview's loss is its pull request's to show. */
    private async unplaced(unplaced: readonly UnplacedApp[]): Promise<AlertInput[]> {
        if (unplaced.length === 0) return [];
        const apps = await dataAccess.client.app.findMany({
            where: {
                id: { in: unplaced.map(({ appId }) => appId) },
                previewSourceAppId: null,
                environment: { type: { not: "PREVIEW" } },
            },
            select: alertAppSelect,
        });
        return apps.flatMap((app) => {
            const found = unplaced.find(({ appId }) => appId === app.id);
            if (!found) return [];
            const detail = stuckOnLostServerDetail({ ...found, app: app.name, why: "UNPLACED" });
            return [appAlert(app, "STUCK_ON_LOST_SERVER", detail, "overview")];
        });
    }

    /**
     * A Continuous PostgreSQL that did not relocate by itself says why, its latest try's failure without a word. An App
     * being restored elsewhere does not run on the lost Server again, even when that one is back.
     */
    private async stuckData(server: LostServer, waits: ReadonlyMap<string, string>): Promise<AlertInput[]> {
        const apps = await dataAccess.client.app.findMany({
            where: {
                replicaRows: { some: { serverId: server.id, desiredState: { not: "STOP" } } },
                OR: [{ appType: { not: "APP" } }, { appVolumes: { some: {} } }],
            },
            select: alertAppSelect,
        });
        const failed = await dataAccess.client.serverLossRecovery.findMany({
            where: {
                lostServerId: server.id,
                kind: "AUTOMATIC",
                phase: "FAILED",
                appId: { in: apps.map(({ id }) => id) },
            },
            select: { appId: true, error: true },
            orderBy: { createdAt: "asc" },
        });
        const notes = new Map(failed.map(({ appId, error }) => [appId, error ?? undefined]));
        for (const [appId, why] of waits) notes.set(appId, why);
        const targets = await this.restoringFrom(server.id);
        return apps.map((app) => {
            const target = targets.get(app.id);
            const lost = { app: app.name, server: server.name, lostAt: server.lostAt };
            const detail = stuckOnLostServerDetail(
                target ? { ...lost, why: "RESTORING", target } : { ...lost, why: "DATA", note: notes.get(app.id) },
            );
            return appAlert(app, "STUCK_ON_LOST_SERVER", detail, "overview");
        });
    }

    /** By App, the name of the Server each open restore elsewhere puts it on. */
    private async restoringFrom(lostServerId: string): Promise<Map<string, string>> {
        const open = await dataAccess.client.serverLossRecovery.findMany({
            where: { lostServerId, phase: { in: OPEN_PHASES } },
            select: { appIds: true, targetServerId: true },
        });
        const servers = await dataAccess.client.computeNode.findMany({
            where: { id: { in: open.map(({ targetServerId }) => targetServerId) } },
            select: { id: true, name: true },
        });
        const names = new Map(servers.map(({ id, name }) => [id, name]));
        return new Map(
            open.flatMap(({ appIds, targetServerId }) =>
                appIds.map((appId) => [appId, names.get(targetServerId) ?? "another Server"] as const),
            ),
        );
    }

    private async blockedMoves(server: LostServer): Promise<AlertInput[]> {
        const owned = await dataAccess.client.workloadOwnership.findMany({
            where: { serverId: server.id },
            select: { workload: true },
        });
        const alerts: AlertInput[] = [];
        for (const kind of Object.keys(FENCEABLE) as FenceableKind[]) {
            const ids = owned.flatMap(({ workload }) =>
                workload.startsWith(FENCEABLE[kind].prefix) ? [workload.slice(FENCEABLE[kind].prefix.length)] : [],
            );
            if (ids.length === 0) continue;
            const stays = await this.staysBecause(server, kind);
            if (!stays) continue;
            for (const app of await this.appsOf(kind, ids)) {
                const detail = stuckOnLostServerDetail({
                    app: app.name,
                    server: server.name,
                    lostAt: server.lostAt,
                    workload: FENCEABLE[kind].words,
                    ...stays,
                });
                alerts.push(appAlert(app, "STUCK_ON_LOST_SERVER", detail, "overview"));
            }
        }
        return alerts;
    }

    /** Undefined while the lease rule still waits, and for a database it lets go: its relocation says why it waits. */
    private async staysBecause(
        { id, signals, disturbed, observingSince }: LostServer,
        kind: FenceableKind,
    ): Promise<{ why: StaysBecause; peer?: string } | undefined> {
        const verdict = await serverLeaseService.verdict(id, { kind, signals, disturbed, observingSince });
        if (verdict.decision === "move" && kind === "cron") return { why: "NOBODY_TAKES_IT" };
        if (verdict.decision !== "blocked") return undefined;
        const peer = await dataAccess.client.computeNode.findFirst({
            where: { id: verdict.serverId ?? "" },
            select: { name: true },
        });
        return { why: verdict.reason, peer: peer?.name };
    }

    private async appsOf(kind: FenceableKind, ids: string[]): Promise<AlertApp[]> {
        const where: Prisma.AppWhereInput =
            kind === "cron" ? { cronJobs: { some: { id: { in: ids } } } } : { id: { in: ids } };
        return dataAccess.client.app.findMany({ where, select: alertAppSelect });
    }

    /**
     * Two minutes after the Replica was made, in the words a rollout fails with. A stopped, deleted or preview App, or
     * one that work on its Volume holds stopped, is not expected to run, and an App mid-rollout is its Deployment's to
     * judge. Apps on an unreachable Compute keep
     * their Alerts as they are.
     */
    async checkReplicas(now = new Date()): Promise<void> {
        const [running, reachable, open] = await Promise.all([
            dataAccess.client.app.findMany({
                where: {
                    desiredState: "RUNNING",
                    deletionStatus: null,
                    previewSourceAppId: null,
                    rollouts: { some: {} },
                    environment: { type: { not: "PREVIEW" }, compute: { status: "READY" } },
                },
                select: runningAppSelect,
            }),
            dataAccess.client.compute.findMany({ where: { status: "READY" }, select: { id: true } }),
            dataAccess.client.alert.findMany({
                where: { kind: "APP_NOT_RUNNING", resolvedAt: null },
                select: { subjectId: true, openedAt: true },
            }),
        ]);
        const held = await volumeWorkHolds(running.map(({ id }) => id));
        const apps = running.filter(({ id }) => !held.has(id));
        const covered = new Set(reachable.map(({ id }) => id));
        const problems = new Map<string, ReplicaProblem[]>();
        await eachApart(
            apps,
            1,
            ({ id }) => `[Alerts] The Replicas of App ${id} were not judged.`,
            async (app) => problems.set(app.id, await this.problemsOf(app, now)),
        );
        const unjudged = new Set(apps.flatMap(({ id }) => (problems.has(id) ? [] : [id])));
        const covers = (alert: { subjectId: string; computeId: string | null }) =>
            !unjudged.has(alert.subjectId) && (!alert.computeId || covered.has(alert.computeId));
        for (const kind of REPLICA_KINDS) {
            const alerts = apps.flatMap((app) => {
                const detail = replicaAlertKinds(problems.get(app.id) ?? []).get(kind);
                return detail ? [appAlert(app, kind, detail, "logs")] : [];
            });
            await alertService.reconcile(kind, alerts, covers);
        }
        const seen = new Map(open.map(({ subjectId, openedAt }) => [subjectId, openedAt.getTime()]));
        await alertService.reconcile("APP_NOT_RUNNING", this.notRunning(apps, problems, seen, now), covers);
    }

    private notRunning(
        apps: RunningApp[],
        problems: Map<string, ReplicaProblem[]>,
        seen: Map<string, number>,
        now: Date,
    ) {
        const short = new Map<string, number>();
        const alerts = apps.flatMap((app) => {
            const [rollout] = app.rollouts;
            if (!rollout || (!rollout.acceptedAt && !rollout.endedAt) || rollout.replicas === 0) return [];
            const ready = app.replicaRows.filter((replica) => replica.ready && replica.desiredState === "RUN").length;
            if (ready >= rollout.replicas) return [];
            const since = notRunningSince.get(app.id) ?? seen.get(app.id) ?? now.getTime();
            short.set(app.id, since);
            if (now.getTime() - since < NOT_RUNNING_AFTER_MS) return [];
            const cause = problems.get(app.id)?.[0]?.detail;
            const detail = notRunningDetail(ready, rollout.replicas, new Date(since), cause);
            return [appAlert(app, "APP_NOT_RUNNING", detail, "logs")];
        });
        notRunningSince = short;
        return alerts;
    }

    private async problemsOf(app: RunningApp, now: Date): Promise<ReplicaProblem[]> {
        const [rollout] = app.rollouts;
        const old = app.replicaRows.filter(
            (replica) => now.getTime() - replica.createdAt.getTime() >= REPLICA_ALERT_AFTER_MS,
        );
        if (!rollout || !old.some((replica) => suspect(replica, now.getTime()))) return [];
        const crashes = new Map(old.map(({ id, crashes }) => [id, crashes]));
        return replicaProblems(await replicaFacts(rollout, old, now)).map((problem) => ({
            ...problem,
            crashes: crashes.get(problem.replicaId) ?? 0,
        }));
    }
}

async function replicaFacts(rollout: Rollout, replicas: RunningApp["replicaRows"], now: Date): Promise<RolloutFacts> {
    const spec = await workloadDesiredService.specOf(rollout.deploymentId);
    const servers = new Map(
        replicas.map(({ serverId, server }) => [
            serverId,
            {
                id: serverId,
                name: server.name,
                heartbeatAt: server.eventCursor?.heartbeatAt ?? null,
                runtimeHealthy: server.eventCursor?.runtimeHealthy ?? null,
            },
        ]),
    );
    return {
        now,
        rollout: {
            replicas: rollout.replicas,
            startedAt: rollout.startedAt,
            acceptedAt: rollout.acceptedAt,
            progressDeadlineSeconds: rollout.progressDeadlineSeconds,
            minReadySeconds: rollout.minReadySeconds,
            image: rollout.deployment.image ?? spec?.image ?? "",
            built: !!rollout.deployment.buildJobName,
            memoryLimitBytes: spec?.resources.memoryLimitBytes ?? null,
            startup: spec?.startup ?? null,
            readiness: spec?.readiness ?? null,
            startupSeconds: startupSeconds(spec?.startup ?? null),
        },
        replicas: replicas.map(({ server: _server, ...replica }) => replica),
        servers: [...servers.values()],
    };
}

const runtimeAlertsService = new RuntimeAlertsService();
export default runtimeAlertsService;

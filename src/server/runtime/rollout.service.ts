import { setTimeout as delay } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import dataAccess from "../adapters/db.client";
import databasePauseService from "../apps/database-pause.service";
import { assertNoDatabaseBackup } from "../backups/backup-policy.utils";
import appDeploymentService from "../deployments/app-deployment.service";
import { dlog } from "../deployments/deployment-logs.service";
import appDomainService from "../domains/app-domain.service";
import cloudflareCacheService from "../domains/cloudflare-cache.service";
import { rolloutSignal } from "../signals/rollout.signal";
import { liveChanges } from "../utils/live-changes.utils";
import { eachApart, runSteps } from "../utils/pass.utils";
import endpointsPort from "./endpoints.port";
import { newestRolloutIds } from "./newest-rollout.utils";
import placementService from "./placement.service";
import { type PlacedReplica, type PlacementServer, pinnedTo, place, placeAll } from "./placement.utils";
import {
    isWait,
    type MachineFacts,
    type MachineReplica,
    nextAvailableAt,
    passDelay,
    type Step,
    step,
} from "./rollout.machine";
import { type RolloutServer, replicaProblems, reportIsFresh, type Waiting } from "./rollout-decide.utils";
import { type RuntimeSpec, startPeriodSeconds, startupSeconds } from "./runtime-spec.utils";
import volumeService from "./volume.service";
import workloadDesiredService from "./workload-desired.service";
import { newReplicaId } from "./workload-plan.utils";

type Transaction = Prisma.TransactionClient;

type RolloutPlan = {
    strategy: "ROLLING" | "RECREATE";
    replicas: number;
    drainSeconds: number;
    minReadySeconds: number;
    progressDeadlineSeconds: number;
    /** Nulls for a fixed count. */
    autoscaleMinReplicas: number | null;
    autoscaleMaxReplicas: number | null;
    autoscaleCpuPercent: number | null;
};

/** So a bug never spins one App's loop. */
const MAX_PASSES = 8;
const UNSTARTED = ["PENDING", "BUILDING"];
/** One with a rollout keeps its rollout's drain time. */
const MOVE_DRAIN_SECONDS = 5;
const CONTAINER_RUNS = ["PULLING", "STARTING", "RUNNING", "BACKOFF"];
/** A Replica told to stop finishes its work first, and needs its place in the network document until it has. */
const NO_CONTAINER = {
    OR: [{ phase: { notIn: CONTAINER_RUNS } }, { server: { lostAt: { not: null } } }],
} satisfies Prisma.ReplicaWhereInput;

const REPLICA_FACTS = {
    id: true,
    deploymentId: true,
    serverId: true,
    desiredState: true,
    phase: true,
    ready: true,
    restarts: true,
    startedAt: true,
    readySince: true,
    lastExitCode: true,
    lastExitOomKilled: true,
    lastExitAt: true,
    lastExitOutput: true,
    message: true,
    createdAt: true,
    drainingAt: true,
    rolloutId: true,
    rollout: { select: { acceptedAt: true } },
} satisfies Prisma.ReplicaSelect;

const OPEN_ROLLOUT = {
    id: true,
    deploymentId: true,
    appId: true,
    strategy: true,
    replicas: true,
    drainSeconds: true,
    minReadySeconds: true,
    progressDeadlineSeconds: true,
    startedAt: true,
    acceptedAt: true,
    deployment: { select: { status: true, image: true, buildJobName: true } },
    app: { select: { environmentId: true, environment: { select: { computeId: true } } } },
} satisfies Prisma.RolloutSelect;
type OpenRollout = Prisma.RolloutGetPayload<{ select: typeof OPEN_ROLLOUT }>;

/** So a rollout waiting for room says so once per reason. */
const toldRefusals = new Map<string, string>();
/** Per rollout, so a Replica that is not ready says why once, as soon as its Agent reports it, not at the deadline. */
const toldProblems = new Map<string, Set<string>>();
/** Per App, the pass due as its ready Replicas outlast their minimum ready time. */
const passesDue = new Map<string, NodeJS.Timeout>();

/**
 * It never acts on a Server's word before that Server applied its current document. Every write is conditional, so a
 * cancel or a newer deploy in between ends a rollout one way only.
 */
class RolloutService {
    /** Replicas of a version that never served stop at its first pass. */
    async open(deploymentId: string, appId: string, plan: RolloutPlan): Promise<string> {
        await this.assertFits(deploymentId, appId, plan.replicas);
        const { id, replaced } = await dataAccess.client.$transaction(async (tx) => {
            const open = await tx.rollout.findMany({
                where: { appId, endedAt: null },
                select: { id: true, deploymentId: true },
            });
            await tx.rollout.updateMany({
                where: { id: { in: open.map((rollout) => rollout.id) } },
                data: { endedAt: new Date() },
            });
            for (const rollout of open) toldProblems.delete(rollout.id);
            const { id } = await tx.rollout.create({ data: { deploymentId, appId, ...plan }, select: { id: true } });
            await tx.app.update({ where: { id: appId }, data: { liveReplicas: plan.replicas } });
            return { id, replaced: open.filter((rollout) => rollout.deploymentId !== deploymentId) };
        });
        for (const rollout of replaced) await appDeploymentService.supersedeRollout(appId, rollout.deploymentId);
        await dlog(deploymentId, rolloutWords(plan));
        return id;
    }

    async waitForEnd(rolloutId: string, timeoutMs: number, pollMs = 1_000) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const rollout = await dataAccess.client.rollout.findUniqueOrThrow({
                where: { id: rolloutId },
                select: { endedAt: true, deployment: { select: { status: true, errorMessage: true } } },
            });
            if (rollout.endedAt) return rollout.deployment;
            if (Date.now() >= deadline)
                throw new ServiceException(
                    `The Replicas are still starting after ${Math.round(timeoutMs / 60_000)} minutes. That goes on; the deployment's log says how it ends.`,
                );
            await delay(pollMs);
        }
    }

    /** Answers the Deployments whose failed rollout should roll the App back to the version before. */
    async follow(appId: string): Promise<string[]> {
        for (let pass = 0; pass < MAX_PASSES; pass++) {
            const rollout = await dataAccess.client.rollout.findFirst({
                where: { appId, endedAt: null },
                orderBy: { startedAt: "desc" },
                select: OPEN_ROLLOUT,
            });
            // Opened by a deploy whose request turns DEPLOYING once its step returns: nothing is decided before.
            if (!rollout || UNSTARTED.includes(rollout.deployment.status)) break;
            const facts = await this.facts(rollout);
            if (facts.open && (await this.awaitDrains(rollout, facts))) break;
            await tellProblems(rollout.deploymentId, facts);
            const next = step(facts);
            if (isWait(next)) {
                followAt(rollout, nextAvailableAt(facts));
                break;
            }
            await this.carryOut(rollout, next).catch((error: unknown) => {
                toldProblems.delete(rollout.id);
                throw error;
            });
        }
        const pending = await dataAccess.client.rollout.findMany({
            where: { appId, rollbackPending: true },
            select: { deploymentId: true },
        });
        return pending.map((row) => row.deploymentId);
    }

    /** The worker may have stopped after removing the endpoints and before hearing from the entrances. */
    private async awaitDrains(rollout: OpenRollout, facts: MachineFacts) {
        const waiting = facts.replicas.filter((replica) => replica.desiredState === "DRAIN" && !replica.drainingAt);
        if (!waiting.length) return false;
        return !(await this.startDrains(rollout.app.environment.computeId, idsOf(waiting)));
    }

    async openApps(): Promise<string[]> {
        const open = await dataAccess.client.rollout.findMany({
            where: { OR: [{ endedAt: null }, { rollbackPending: true }] },
            select: { appId: true },
            distinct: ["appId"],
        });
        return open.map(({ appId }) => appId);
    }

    async openAppsOf(serverId: string, replicaIds?: string[]): Promise<string[]> {
        const open = await dataAccess.client.rollout.findMany({
            where: {
                endedAt: null,
                app: { replicaRows: { some: { serverId, ...(replicaIds ? { id: { in: replicaIds } } : {}) } } },
            },
            select: { appId: true },
            distinct: ["appId"],
        });
        return open.map(({ appId }) => appId);
    }

    async tidy(): Promise<void> {
        await runSteps({
            "[Rollout] Moved Replicas were not stopped.": () => this.finishMoves(),
            "[Rollout] Replicas that gave way were not placed again.": () => this.restoreYielded(),
            "[Rollout] Surplus Replicas were not stopped.": () => this.finishScaleIns(),
            "[Rollout] Stopped Replicas were not removed.": () => this.removeStopped(),
        });
    }

    /**
     * Surplus Replicas leave every entrance's rotation first and go once their drain time passed. Answers undefined,
     * changing nothing, if the sampled rollout stopped serving while the autoscaler read CPU.
     */
    async scale(appId: string, replicas: number, rolloutId: string): Promise<ScaleResult | undefined> {
        const computeId = await computeOf(appId);
        const result = await placementService.withPlacement(computeId, (tx, state) =>
            this.writeScale(tx, appId, replicas, rolloutId, state),
        );
        if (!result) return undefined;
        const { touched, drained, ...answer } = result;
        if (touched.length === 0) return answer;
        workloadDesiredService.publish(touched);
        if (drained.length > 0) await this.startDrains(computeId, drained);
        liveChanges.publish({ topic: "app", id: appId });
        return answer;
    }

    private async writeScale(
        tx: Transaction,
        appId: string,
        replicas: number,
        rolloutId: string,
        state: PlacementStateLike,
    ) {
        const app = await tx.app.findUniqueOrThrow({ where: { id: appId }, select: { desiredState: true } });
        const rolling = await tx.rollout.count({ where: { appId, endedAt: null } });
        const running = await tx.rollout.findFirst({
            where: { appId, acceptedAt: { not: null } },
            orderBy: { startedAt: "desc" },
            select: OPEN_ROLLOUT,
        });
        if (app.desiredState === "STOPPED" || rolling > 0 || running?.id !== rolloutId) return undefined;
        await tx.app.update({ where: { id: appId }, data: { liveReplicas: replicas } });
        await tx.rollout.update({ where: { id: running.id }, data: { replicas } });
        const present = await presentReplicas(tx, running.id);
        if (present.length < replicas) {
            const { touched, placed, refused } = await this.place(tx, running, replicas - present.length, state);
            return { touched, drained: [], running: present.length + placed, waiting: refused };
        }
        const surplus = surplusOf(present, present.length - replicas);
        const yielded = surplus.filter(({ desiredState }) => desiredState === "STOP").map(({ id }) => id);
        const drained = surplus.filter(({ desiredState }) => desiredState === "RUN").map(({ id }) => id);
        await tx.replica.deleteMany({ where: { id: { in: yielded } } });
        await tx.replica.updateMany({
            where: { id: { in: drained }, desiredState: "RUN" },
            data: { desiredState: "DRAIN", drainingAt: null },
        });
        const touched = surplus.filter(({ desiredState }) => desiredState === "RUN").map(({ serverId }) => serverId);
        return { touched, drained, running: replicas, waiting: undefined };
    }

    /** A Replica being moved, one a rollout or a Stop drains, is theirs to stop. */
    private async finishScaleIns(now = new Date()) {
        const draining = await dataAccess.client.replica.findMany({
            where: {
                role: "APP",
                desiredState: "DRAIN",
                rollout: { acceptedAt: { not: null }, autoscaleMaxReplicas: { not: null } },
                app: { desiredState: "RUNNING", liveReplicas: { gt: 0 }, rollouts: { none: { endedAt: null } } },
            },
            select: {
                id: true,
                serverId: true,
                server: { select: { computeId: true } },
                drainingAt: true,
                rollout: { select: { drainSeconds: true } },
            },
        });
        if (draining.length === 0) return;
        const replacing = await dataAccess.client.replica.findMany({
            where: { replacesId: { in: idsOf(draining) } },
            select: { replacesId: true },
        });
        const moved = new Set(replacing.map(({ replacesId }) => replacesId));
        const surplus = draining.filter(({ id }) => !moved.has(id));
        const waiting = Map.groupBy(
            surplus.filter((row) => !row.drainingAt),
            (row) => row.server.computeId,
        );
        for (const [computeId, rows] of waiting) await this.startDrains(computeId, idsOf(rows));
        const due = surplus.filter(
            ({ drainingAt, rollout }) =>
                drainingAt && now.getTime() - drainingAt.getTime() >= (rollout?.drainSeconds ?? 0) * 1000,
        );
        if (due.length === 0) return;
        await dataAccess.client.replica.updateMany({
            where: { id: { in: idsOf(due) }, desiredState: "DRAIN" },
            data: { desiredState: "STOP" },
        });
        workloadDesiredService.publish(due.map(({ serverId }) => serverId));
    }

    /**
     * Those of versions before the one the App runs, and those it scaled in, once their containers are gone. The
     * Replicas of a rollout that failed since stay, with their logs, until another finishes.
     */
    private async removeStopped() {
        const stopped = await dataAccess.client.replica.findMany({
            where: {
                role: "APP",
                desiredState: "STOP",
                yieldedAt: null,
                app: { desiredState: "RUNNING", rollouts: { none: { endedAt: null } } },
                ...NO_CONTAINER,
            },
            select: {
                id: true,
                appId: true,
                serverId: true,
                drainingAt: true,
                rollout: { select: { id: true, startedAt: true, autoscaleMaxReplicas: true } },
            },
        });
        if (stopped.length === 0) return;
        const running = await this.runningRollouts([...new Set(stopped.map(({ appId }) => appId))]);
        const gone = stopped.filter(({ appId, drainingAt, rollout }) => {
            const current = running.get(appId);
            if (!current || !rollout) return false;
            const scaledIn = !!drainingAt && rollout.autoscaleMaxReplicas !== null;
            return rollout.id === current.id ? scaledIn : rollout.startedAt < current.startedAt;
        });
        if (gone.length === 0) return;
        await dataAccess.client.replica.deleteMany({ where: { id: { in: idsOf(gone) }, desiredState: "STOP" } });
        workloadDesiredService.publish(gone.map(({ serverId }) => serverId));
    }

    /**
     * The Replicas leave every entrance's rotation first, so no new request reaches one, then stop. A database's stop at
     * once: no other Replica takes its connections, so leaving the rotation first only makes the time without it longer.
     *
     * `appStopped` marks the App stopped in the same transaction that takes its Replicas out of rotation: never stopped
     * while they serve, never running once they left, and the proxy documents that take them out already say so. A
     * failure after it leaves a stopped App whose Replicas are on their way out, which a Stop again finishes. It is
     * stopped since the first of those Stops.
     */
    async stopAll(appId: string, { appStopped = false } = {}) {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: { appType: true, environment: { select: { computeId: true } } },
        });
        const { computeId } = app.environment;
        const database = app.appType !== "APP";
        const leaving = await placementService.withPlacement(computeId, async (tx) => {
            if (appStopped) {
                await appDeploymentService.cancelPendingInTransaction(tx, appId);
                if (database) await assertNoDatabaseBackup(tx, [appId]);
                await tx.app.updateMany({
                    where: { id: appId, desiredState: { not: "STOPPED" } },
                    data: { stoppedAt: new Date() },
                });
            }
            const stopped = appStopped ? { desiredState: "STOPPED" } : {};
            await tx.app.update({ where: { id: appId }, data: { liveReplicas: 0, ...stopped } });
            if (database) return haltReplicas(tx, appId);
            return replicasTo(tx, { appId, desiredState: "RUN" }, { desiredState: "DRAIN", drainingAt: new Date() });
        });
        // The dashboard reads it stopping at once, not after the entrances applied it.
        liveChanges.publish({ topic: "app", id: appId });
        if (database) {
            workloadDesiredService.publish(leaving);
            await endpointsPort.tell(computeId);
            return;
        }
        if (leaving.length > 0) await this.publish(computeId, leaving, true);
        const halted = await placementService.withPlacement(computeId, (tx) => haltReplicas(tx, appId));
        if (halted.length > 0) await this.publish(computeId, halted, true);
    }

    /** Nothing writes to its Volumes once this returns. */
    async waitForStopped(appId: string, timeoutMs: number, pollMs = 1_000) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            if (await this.isStopped(appId)) return;
            if (Date.now() >= deadline)
                throw new Error(`The App's containers did not stop within ${Math.round(timeoutMs / 1000)} seconds.`);
            await delay(pollMs);
        }
    }

    async runningContainers(appIds: string[]): Promise<number> {
        return dataAccess.client.replica.count({
            where: { appId: { in: appIds }, role: "APP", phase: { in: CONTAINER_RUNS } },
        });
    }

    /** Those with a stopped Replica on this Server; undefined `replicaIds` means any of its Replicas. */
    async stoppedAppsOf(serverId: string, replicaIds?: string[]): Promise<string[]> {
        const stopped = await dataAccess.client.replica.findMany({
            where: {
                serverId,
                role: "APP",
                phase: { notIn: CONTAINER_RUNS },
                ...(replicaIds ? { id: { in: replicaIds } } : {}),
            },
            select: { appId: true },
            distinct: ["appId"],
        });
        return stopped.map(({ appId }) => appId);
    }

    async isStopped(appId: string) {
        const running = await dataAccess.client.replica.count({
            where: { appId, role: "APP", phase: { in: CONTAINER_RUNS } },
        });
        return running === 0;
    }

    async runningRollouts(appIds: string[]) {
        const rollouts = await dataAccess.client.rollout.findMany({
            where: { id: { in: await newestRolloutIds(dataAccess.client, appIds, "running") } },
            select: { id: true, appId: true, deploymentId: true, startedAt: true },
        });
        return new Map(rollouts.map((rollout) => [rollout.appId, rollout]));
    }

    private async assertFits(deploymentId: string, appId: string, replicas: number) {
        if (replicas === 0) return;
        const computeId = await computeOf(appId);
        const refused = await placementService.withPlacement(computeId, async (tx, state) => {
            const others = state.replicas.filter((replica) => replica.appId !== appId);
            const request = await placementService.requestFor(tx, appId, state, deploymentId);
            const result = placeAll(Array(replicas).fill(request), state.servers, others, String);
            return "refused" in result ? result.refused : undefined;
        });
        if (refused && !refused.waits) throw new DeploymentFailedException(refused.detail, "ROLLOUT");
    }

    private async facts(rollout: OpenRollout): Promise<MachineFacts> {
        // A database's connection pooler rolls on its own (connection-pooler.service.ts), never with the database.
        const rows = await dataAccess.client.replica.findMany({
            where: { appId: rollout.appId, role: "APP" },
            select: REPLICA_FACTS,
            orderBy: { id: "asc" },
        });
        const replicas: MachineReplica[] = rows.map(({ rollout: startedBy, ...row }) => ({
            ...row,
            proven: !!startedBy?.acceptedAt,
        }));
        const [spec, servers] = await Promise.all([
            workloadDesiredService.specOf(rollout.deploymentId),
            this.servers([...new Set(rows.map(({ serverId }) => serverId))]),
        ]);
        const now = new Date();
        return {
            now,
            open: rollout.deployment.status === "DEPLOYING",
            rollout: machineRollout(rollout, spec),
            replicas,
            servers: servers.map(({ server }) => server),
            pendingServerIds: servers.filter(({ pending }) => pending).map(({ server }) => server.id),
            waiting: await this.waitingOf(rollout, replicas, servers, now),
        };
    }

    /** Its Volumes first: a Replica whose Volume is not made never joins its Server's document. */
    private async waitingOf(
        rollout: OpenRollout,
        replicas: MachineReplica[],
        servers: { server: RolloutServer }[],
        now: Date,
    ): Promise<Waiting | undefined> {
        const volumes = await volumeService.waitOf(rollout.appId);
        if (volumes) return volumes;
        const current = replicas.filter(
            ({ rolloutId, desiredState }) => rolloutId === rollout.id && desiredState !== "STOP",
        );
        const refused = toldRefusals.get(rollout.deploymentId);
        if (refused && current.length < rollout.replicas) return { detail: refused, terminal: false };
        const quiet = servers.find(
            ({ server }) => current.some(({ serverId }) => serverId === server.id) && !reportIsFresh(server, now),
        );
        if (!quiet) return undefined;
        return {
            detail: `Server ${quiet.server.name} can't be reached, so the Replica on it can't start. Check the Server.`,
            terminal: false,
        };
    }

    /** A Server declared lost is never waited on: its Replicas were stopped or replaced, and it may not come back. */
    private async servers(ids: string[]): Promise<{ server: RolloutServer; pending: boolean }[]> {
        const rows = await dataAccess.client.computeNode.findMany({
            where: { id: { in: ids } },
            select: {
                id: true,
                name: true,
                lostAt: true,
                eventCursor: { select: { heartbeatAt: true, runtimeHealthy: true, workloadsRevision: true } },
            },
        });
        return Promise.all(
            rows.map(async ({ id, name, lostAt, eventCursor }) => {
                const { revision } = await workloadDesiredService.desiredFor(id);
                return {
                    server: {
                        id,
                        name,
                        heartbeatAt: eventCursor?.heartbeatAt ?? null,
                        runtimeHealthy: eventCursor?.runtimeHealthy ?? null,
                    },
                    pending: !lostAt && eventCursor?.workloadsRevision !== revision,
                };
            }),
        );
    }

    private async carryOut(rollout: OpenRollout, next: Step) {
        const { deploymentId, appId } = rollout;
        const computeId = rollout.app.environment.computeId;
        if (await this.stopsServing(rollout, next)) await databasePauseService.beforeStop([appId]);
        const touched = await placementService.withPlacement(computeId, (tx, state) =>
            this.write(tx, rollout, next, state),
        );
        if (!touched) return;
        if (next.fail || next.finish || next.end) toldProblems.delete(rollout.id);
        const endpointsMoved = next.drain.length > 0 || next.stop.length > 0 || next.accept;
        const late = await this.publish(computeId, touched, endpointsMoved);
        if (next.fail || next.finish)
            await appDeploymentService.announceRollout(appId, deploymentId, next.fail?.detail);
        if (next.fail) await this.failed(rollout, next.fail);
        if (next.drain.length > 0) {
            if (!late.length) await startDrainClock(next.drain);
            await dlog(deploymentId, drainWords(next.drain, late, rollout.drainSeconds));
        }
        if (next.stop.length > 0) await dlog(deploymentId, `Stopped ${replicaWords(next.stop)}.`);
        if (next.accept) await dlog(deploymentId, "Every Replica of this Deployment is available.");
        liveChanges.publish({ topic: "app", id: appId });
        if (next.finish) {
            await dlog(deploymentId, "Rollout finished: every Replica runs this Deployment.");
            // Purging Cloudflare's cache must not hold up the next pass; its outcome goes to the Deployment's log.
            CatchUtils.detach(
                cloudflareCacheService.afterRollout({ id: rollout.id, appId, deploymentId }),
                "[Cloudflare] Cache not purged after a rollout",
            );
        }
        // Its domains go live with it rather than at the next minute's reconcile. Their DNS and certificate checks
        // must not hold up the rollout; the reconcile retries what fails here.
        if (next.accept)
            CatchUtils.detach(
                appDomainService.syncWaitingForApp(appId),
                "[App domains] Not checked as the App went live",
            );
    }

    /** The version that runs stops before the next one starts. */
    private async stopsServing({ strategy }: OpenRollout, { stop, drain, fail }: Step) {
        if (strategy !== "RECREATE" || fail) return false;
        const serving = await dataAccess.client.replica.count({
            where: { id: { in: [...stop, ...drain] }, desiredState: "RUN", ready: true },
        });
        return serving > 0;
    }

    private async write(tx: Transaction, rollout: OpenRollout, next: Step, state: PlacementStateLike) {
        const now = new Date();
        if (!(await this.recordStep(tx, rollout, next, now))) return undefined;
        const touched = new Set<string>();
        const changed = await tx.replica.findMany({
            where: { appId: rollout.appId, id: { in: [...next.stop, ...next.drain] } },
            select: { serverId: true },
        });
        for (const { serverId } of changed) touched.add(serverId);
        await tx.replica.updateMany({
            where: { appId: rollout.appId, id: { in: next.stop } },
            data: { desiredState: "STOP" },
        });
        await tx.replica.updateMany({
            where: { appId: rollout.appId, id: { in: next.drain }, desiredState: "RUN" },
            data: { desiredState: "DRAIN", drainingAt: null },
        });
        if (next.place > 0)
            for (const id of (await this.place(tx, rollout, next.place, state)).touched) touched.add(id);
        // Replicas of versions before the one that now serves go with their logs once its rollout finished; those whose
        // containers still stop go later (removeStopped).
        if (next.finish)
            await tx.replica.deleteMany({
                where: {
                    appId: rollout.appId,
                    role: "APP",
                    desiredState: "STOP",
                    rolloutId: { not: rollout.id },
                    ...NO_CONTAINER,
                },
            });
        return [...touched];
    }

    /** A Replica that fits nowhere waits for capacity until the progress deadline; the log says so once. */
    private async place(tx: Transaction, rollout: OpenRollout, count: number, state: PlacementStateLike) {
        const touched: string[] = [];
        const { servers } = state;
        let request = await placementService.requestFor(tx, rollout.appId, state, rollout.deploymentId);
        for (let index = 0; index < count; index++) {
            const placement = place(request, servers, state.replicas);
            if ("refused" in placement) {
                await this.tellRefusal(rollout.deploymentId, placement.refused.detail);
                return { touched, placed: index, refused: placement.refused.detail };
            }
            touched.push(...(await makeRoom(tx, placement, state)));
            // The App's new Volumes get this Server, and its next Replicas follow them.
            if (request.newVolumeBytes) await volumeService.assign(tx, rollout.appId, placement.serverId);
            request = pinnedTo(request, placement.serverId);
            const id = newReplicaId();
            await tx.replica.create({
                data: {
                    id,
                    appId: rollout.appId,
                    environmentId: rollout.app.environmentId,
                    deploymentId: rollout.deploymentId,
                    rolloutId: rollout.id,
                    serverId: placement.serverId,
                },
            });
            state.replicas.push({ ...request, id, serverId: placement.serverId, movable: false });
            touched.push(placement.serverId);
            await dlog(rollout.deploymentId, `Starting Replica ${id} on ${serverName(servers, placement.serverId)}.`);
        }
        return { touched, placed: count, refused: undefined };
    }

    private async tellRefusal(deploymentId: string, detail: string) {
        if (toldRefusals.get(deploymentId) === detail) return;
        toldRefusals.set(deploymentId, detail);
        await dlog(deploymentId, `[WARN] Waiting for room: ${detail}`);
    }

    private async recordStep(tx: Transaction, rollout: OpenRollout, next: Step, now: Date) {
        const ends = next.end || next.finish || !!next.fail;
        if (!next.accept && !ends) return true;
        const rollbackPending = next.fail ? await this.needsRollback(tx, rollout, next.fail.stopped) : false;
        const { count } = await tx.rollout.updateMany({
            where: { id: rollout.id, endedAt: null },
            data: { ...(next.accept ? { acceptedAt: now } : {}), ...(ends ? { endedAt: now } : {}), rollbackPending },
        });
        if (!count) return false;
        if (!next.finish && !next.fail) return true;
        const recorded = await appDeploymentService.recordRollout(
            tx,
            rollout.appId,
            rollout.deploymentId,
            next.fail?.detail,
            next.fail?.image ? "IMAGE" : "ROLLOUT",
        );
        if (!recorded && rollbackPending)
            await tx.rollout.update({ where: { id: rollout.id }, data: { rollbackPending: false } });
        return recorded;
    }

    /** A partially replaced version can still be live with fewer Replicas than its accepted count. */
    private async needsRollback(tx: Transaction, { appId }: OpenRollout, crashed: boolean) {
        if (crashed) return true;
        const previous = await tx.rollout.findFirst({
            where: { appId, acceptedAt: { not: null } },
            orderBy: { acceptedAt: "desc" },
            select: {
                replicas: true,
                _count: { select: { startedReplicas: { where: { role: "APP", desiredState: "RUN", ready: true } } } },
            },
        });
        return !previous || previous._count.startedReplicas < previous.replicas;
    }

    private async failed({ deploymentId }: OpenRollout, verdict: NonNullable<Step["fail"]>) {
        toldRefusals.delete(deploymentId);
        await dlog(deploymentId, `[ERROR] Rollout failed: ${verdict.detail}`);
        if (verdict.output) {
            await dlog(deploymentId, "Last output of the failed Replica:");
            await dlog(
                deploymentId,
                verdict.output.endsWith("\n") ? verdict.output : `${verdict.output}\n`,
                false,
                false,
            );
        }
    }

    private async publish(computeId: string, serverIds: string[], endpointsMoved: boolean) {
        if (serverIds.length > 0) workloadDesiredService.publish(serverIds);
        return endpointsMoved ? endpointsPort.changed(computeId) : [];
    }

    /**
     * Every entrance routes to a ready Replica of the App at every moment: the old Replica leaves the rotation only
     * once its replacement is available, and its drain time starts only once every entrance applied that.
     */
    private async finishMoves() {
        const moving = await dataAccess.client.replica.findMany({
            where: { replacesId: { not: null } },
            select: { ...REPLICA_FACTS, replacesId: true, appId: true },
        });
        const unacknowledged = new Map<string, string[]>();
        for (const replacement of moving) {
            const waiting = await this.finishMove(replacement).catch((error: unknown) => {
                console.error(`[Rollout] The move of Replica ${replacement.replacesId} did not advance.`, error);
                return undefined;
            });
            if (waiting)
                unacknowledged.set(waiting.computeId, [...(unacknowledged.get(waiting.computeId) ?? []), waiting.id]);
        }
        await eachApart(
            [...unacknowledged],
            1,
            ([computeId]) => `[Rollout] Moves on Compute ${computeId} did not advance.`,
            ([computeId, ids]) => this.startDrains(computeId, ids),
        );
    }

    private async startDrains(computeId: string, ids: string[]) {
        const late = await endpointsPort.changed(computeId);
        if (late.length === 0) await startDrainClock(ids);
        else
            console.warn(
                `[Rollout] ${late.join(", ")} still route to ${replicaWords(ids)}, which keep serving until they apply.`,
            );
        return late.length === 0;
    }

    private async finishMove(replacement: { id: string; appId: string; replacesId: string | null } & MovingFacts) {
        const moved = await dataAccess.client.replica.findUnique({
            where: { id: replacement.replacesId ?? "" },
            select: MOVED,
        });
        if (replacement.desiredState === "STOP" && moved?.desiredState === "DRAIN")
            return this.finishDrain(moved, replacement.id, await computeOf(replacement.appId));
        if (!moved || moved.desiredState === "STOP" || replacement.desiredState === "STOP") {
            await dataAccess.client.replica.update({ where: { id: replacement.id }, data: { replacesId: null } });
            return undefined;
        }
        const [answer] = await this.servers([replacement.serverId]);
        if (!answer || answer.pending || !replacement.ready || !reportIsFresh(answer.server, new Date()))
            return undefined;
        const computeId = await computeOf(replacement.appId);
        if (moved.desiredState === "RUN") {
            // Out of the rotation, with no drain time yet: it starts once every entrance applied this.
            await dataAccess.client.replica.updateMany({
                where: { id: moved.id, desiredState: "RUN" },
                data: { desiredState: "DRAIN", drainingAt: null },
            });
            await this.publish(computeId, [moved.serverId], false);
            return { computeId, id: moved.id };
        }
        return this.finishDrain(moved, replacement.id, computeId);
    }

    private async finishDrain(moved: MovedReplica, replacementId: string, computeId: string) {
        if (!moved.drainingAt) return { computeId, id: moved.id };
        const drainMs = (moved.rollout?.drainSeconds ?? MOVE_DRAIN_SECONDS) * 1000;
        if (Date.now() - moved.drainingAt.getTime() < drainMs) return undefined;
        await dataAccess.client.$transaction([
            dataAccess.client.replica.update({ where: { id: moved.id }, data: { desiredState: "STOP" } }),
            dataAccess.client.replica.update({ where: { id: replacementId }, data: { replacesId: null } }),
        ]);
        await this.publish(computeId, [moved.serverId], true);
        return undefined;
    }

    /** Each is started again where it fits without making room, while its version is still the one its App runs. */
    private async restoreYielded() {
        const yielded = await dataAccess.client.replica.findMany({
            where: { yieldedAt: { not: null }, desiredState: "STOP", app: { desiredState: { not: "STOPPED" } } },
            select: YIELDED,
        });
        const running = await this.runningRollouts([...new Set(yielded.map(({ appId }) => appId))]);
        await eachApart(
            yielded,
            1,
            ({ id }) => `[Rollout] Replica ${id}, which gave way, was not placed again.`,
            (replica) =>
                !replica.rolloutId || running.get(replica.appId)?.id !== replica.rolloutId
                    ? dataAccess.client.replica.deleteMany({ where: { id: replica.id } })
                    : this.restore(replica),
        );
    }

    private async restore(replica: Prisma.ReplicaGetPayload<{ select: typeof YIELDED }>) {
        const computeId = await computeOf(replica.appId);
        const serverId = await placementService.withPlacement(computeId, async (tx, state) => {
            const request = await placementService.requestFor(tx, replica.appId, state, replica.deploymentId);
            const placement = place(request, state.servers, state.replicas);
            if ("refused" in placement || placement.moves.length > 0 || placement.stops.length > 0) return undefined;
            if (request.newVolumeBytes) await volumeService.assign(tx, replica.appId, placement.serverId);
            await tx.replica.delete({ where: { id: replica.id } });
            const { id: _id, ...rest } = replica;
            await tx.replica.create({ data: { ...rest, id: newReplicaId(), serverId: placement.serverId } });
            return placement.serverId;
        });
        if (serverId) await this.publish(computeId, [serverId], false);
    }
}

/** Answers the Servers of those it changed. */
async function replicasTo(
    tx: Transaction,
    where: Prisma.ReplicaWhereInput,
    data: Prisma.ReplicaUpdateManyMutationInput,
) {
    const changed = await tx.replica.updateManyAndReturn({
        where: { ...where, role: "APP" },
        data,
        select: { serverId: true },
    });
    return changed.map(({ serverId }) => serverId);
}

const haltReplicas = (tx: Transaction, appId: string) =>
    replicasTo(tx, { appId, desiredState: { not: "STOP" } }, { desiredState: "STOP" });

const YIELDED = { id: true, appId: true, deploymentId: true, environmentId: true, rolloutId: true } as const;

const MOVED = {
    id: true,
    serverId: true,
    desiredState: true,
    drainingAt: true,
    rollout: { select: { drainSeconds: true } },
} as const;

type MovedReplica = Prisma.ReplicaGetPayload<{ select: typeof MOVED }>;

type ScaleResult = { running: number; waiting: string | undefined };

type PresentReplica = { id: string; serverId: string; desiredState: string; ready: boolean; createdAt: Date };

const idsOf = (rows: { id: string }[]) => rows.map(({ id }) => id);

/**
 * A Replica a move replaces does not count (its replacement does); those a higher priority class stopped do, as they
 * come back on their own.
 */
async function presentReplicas(tx: Transaction, rolloutId: string): Promise<PresentReplica[]> {
    const rows = await tx.replica.findMany({
        where: {
            rolloutId,
            role: "APP",
            OR: [{ desiredState: "RUN" }, { desiredState: "STOP", yieldedAt: { not: null } }],
        },
        select: { id: true, serverId: true, desiredState: true, ready: true, createdAt: true },
    });
    const replacing = await tx.replica.findMany({
        where: { replacesId: { in: idsOf(rows) } },
        select: { replacesId: true },
    });
    const moved = new Set(replacing.map(({ replacesId }) => replacesId));
    return rows.filter(({ id }) => !moved.has(id));
}

/** Priority-stopped first, then not ready, then on the Server running most of the App's, then the newest. */
function surplusOf(present: PresentReplica[], count: number) {
    const perServer = new Map<string, number>();
    for (const { serverId } of present) perServer.set(serverId, (perServer.get(serverId) ?? 0) + 1);
    const rank = (replica: PresentReplica) => [
        replica.desiredState === "STOP" ? 0 : 1,
        replica.ready ? 1 : 0,
        -(perServer.get(replica.serverId) ?? 0),
        -replica.createdAt.getTime(),
    ];
    const byRank = (a: PresentReplica, b: PresentReplica) => {
        const [left, right] = [rank(a), rank(b)];
        const index = left.findIndex((value, at) => value !== right[at]);
        return index < 0 ? a.id.localeCompare(b.id) : (left[index] ?? 0) - (right[index] ?? 0);
    };
    return [...present].sort(byRank).slice(0, Math.max(0, count));
}

/**
 * Terminal ones fail the rollout in the same pass, which logs them. Each problem is told once by its plain sentence,
 * whatever facts below it change, such as a check command's output; only one that waits for the progress deadline
 * names it, since the others fail sooner by themselves.
 */
async function tellProblems(deploymentId: string, facts: MachineFacts) {
    if (!facts.open || facts.rollout.acceptedAt) return;
    const { id } = facts.rollout;
    const replicas = facts.replicas.filter(({ rolloutId }) => rolloutId === id);
    const minutes = Math.round(facts.rollout.progressDeadlineSeconds / 60);
    const deadline = ` The rollout fails if it is not ready within ${minutes} ${minutes === 1 ? "minute" : "minutes"} of its last progress.`;
    for (const { replicaId, detail, terminal, untilDeadline } of replicaProblems({ ...facts, replicas })) {
        const [plain = "", ...technical] = detail.split("\n");
        if (terminal || toldProblems.get(id)?.has(plain)) continue;
        toldProblems.set(id, (toldProblems.get(id) ?? new Set()).add(plain));
        const line = `[WARN] Replica ${replicaId} is not ready yet: ${plain}${untilDeadline ? deadline : ""}`;
        await dlog(deploymentId, [line, ...technical].join("\n"));
    }
}

type PlacementStateLike = { servers: PlacementServer[]; replicas: PlacedReplica[] };
type MovingFacts = { serverId: string; desiredState: string; ready: boolean };

function machineRollout(rollout: OpenRollout, spec: RuntimeSpec | undefined): MachineFacts["rollout"] {
    return {
        id: rollout.id,
        strategy: rollout.strategy === "RECREATE" ? "RECREATE" : "ROLLING",
        replicas: rollout.replicas,
        drainSeconds: rollout.drainSeconds,
        minReadySeconds: rollout.minReadySeconds,
        progressDeadlineSeconds: rollout.progressDeadlineSeconds,
        startedAt: rollout.startedAt,
        acceptedAt: rollout.acceptedAt,
        image: rollout.deployment.image ?? spec?.image ?? "",
        built: !!rollout.deployment.buildJobName,
        memoryLimitBytes: spec?.resources.memoryLimitBytes ?? null,
        startup: spec?.startup ?? null,
        startupSeconds: startupSeconds(spec?.startup ?? null),
        startPeriodSeconds: startPeriodSeconds(spec?.startup ?? null),
        readiness: spec?.readiness ?? null,
    };
}

/**
 * A Replica outlasting its minimum ready time sends no report, so its rollout would be accepted only at the next tick:
 * a pass is asked for then instead. The worker follows each App once at a time, so an extra pass is harmless.
 */
function followAt(rollout: { appId: string; deploymentId: string }, at: Date | undefined) {
    clearTimeout(passesDue.get(rollout.appId));
    passesDue.delete(rollout.appId);
    const delay = passDelay(at, new Date());
    if (delay === undefined) return;
    const timer = setTimeout(() => {
        passesDue.delete(rollout.appId);
        CatchUtils.detach(
            rolloutSignal.publish({ appId: rollout.appId, deploymentId: rollout.deploymentId }),
            "[Rollout] The pass as its Replicas became available was not asked for",
        );
    }, delay);
    timer.unref();
    passesDue.set(rollout.appId, timer);
}

export async function makeRoom(
    tx: Transaction,
    placement: { moves: { replicaId: string; from: string; to: string }[]; stops: string[] },
    state: PlacementStateLike,
) {
    const touched: string[] = [];
    if (placement.stops.length > 0) {
        await tx.replica.updateMany({
            where: { id: { in: placement.stops } },
            data: { desiredState: "STOP", yieldedAt: new Date() },
        });
        const stopped = state.replicas.filter(({ id }) => placement.stops.includes(id));
        touched.push(...stopped.map(({ serverId }) => serverId));
        state.replicas = state.replicas.filter(({ id }) => !placement.stops.includes(id));
    }
    for (const move of placement.moves) {
        const moved = await tx.replica.findUniqueOrThrow({
            where: { id: move.replicaId },
            select: { appId: true, environmentId: true, deploymentId: true, rolloutId: true },
        });
        await tx.replica.create({
            data: { ...moved, id: newReplicaId(), serverId: move.to, replacesId: move.replicaId },
        });
        const placed = state.replicas.find(({ id }) => id === move.replicaId);
        if (placed) placed.serverId = move.to;
        touched.push(move.to);
    }
    return touched;
}

async function computeOf(appId: string) {
    const app = await dataAccess.client.app.findUniqueOrThrow({
        where: { id: appId },
        select: { environment: { select: { computeId: true } } },
    });
    return app.environment.computeId;
}

function serverName(servers: PlacementServer[], id: string) {
    return servers.find((server) => server.id === id)?.name ?? id;
}

/**
 * So a drained Replica serves what is in flight for the whole drain time after the last proxy stopped sending it more.
 */
async function startDrainClock(ids: string[]) {
    await dataAccess.client.replica.updateMany({
        where: { id: { in: ids }, desiredState: "DRAIN", drainingAt: null },
        data: { drainingAt: new Date() },
    });
}

function drainWords(ids: string[], late: string[], drainSeconds: number) {
    const stopping = `stopping in ${drainSeconds}s.`;
    if (late.length === 0) return `Took ${replicaWords(ids)} out of rotation on every entrance; ${stopping}`;
    const servers = late.length === 1 ? `Server ${late[0]}` : `Servers ${late.join(", ")}`;
    return `[WARN] Took ${replicaWords(ids)} out of rotation; ${servers} did not apply it within 10s and keeps routing there until it does; the Replicas keep serving.`;
}

const replicaWords = (ids: string[]) => (ids.length === 1 ? `Replica ${ids[0]}` : `Replicas ${ids.join(", ")}`);

function rolloutWords(plan: RolloutPlan) {
    if (plan.replicas === 0) return "The App is stopped, so it stays stopped. Start it to run this Deployment.";
    const count = plan.replicas === 1 ? "1 Replica" : `${plan.replicas} Replicas`;
    return plan.strategy === "RECREATE"
        ? `Rolling out ${count}: the running version stops first, as its Volume is not shared.`
        : `Rolling out ${count}, one at a time: each old Replica stops once a new one is available.`;
}

const rolloutService = new RolloutService();
export default rolloutService;

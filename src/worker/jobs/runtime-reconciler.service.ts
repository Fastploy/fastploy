import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import appEventService from "@/server/apps/app-event.service";
import connectionPoolerService from "@/server/apps/connection-pooler.service";
import postgresUpgradeService from "@/server/apps/postgres-upgrade.service";
import postgresWalStreamService from "@/server/backups/postgres-wal-stream.service";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import computeStatusService from "@/server/compute/compute-status.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import deploymentSealingService from "@/server/deployments/deployment-sealing.service";
import controlPlaneRestoreService from "@/server/runtime/control-plane-restore.service";
import cronJobPlacementService from "@/server/runtime/cron-job-placement.service";
import drainService from "@/server/runtime/drain.service";
import replicaSpreadService from "@/server/runtime/replica-spread.service";
import rolloutService from "@/server/runtime/rollout.service";
import volumeMoveService from "@/server/runtime/volume-move.service";
import volumeRelocationService from "@/server/runtime/volume-relocation.service";
import { eachApart, runSteps } from "@/server/utils/pass.utils";
import scheduleService from "./schedule.service";
import stackDeploymentRunner from "./stack-deployment-runner.service";

const DEPLOYING_COMPUTES = { status: { not: "DECOMMISSIONING" } };

/**
 * Follows an App's rollout on `fastploy_rollout` and `fastploy_replica`, and every five seconds for drain times,
 * deadlines and reports that stopped coming. One App's passes run one after another; a signal during a pass runs one
 * more.
 */
class RuntimeReconcilerService {
    private readonly following = new Map<string, Promise<void>>();
    private readonly again = new Set<string>();

    configure() {
        scheduleService.scheduleJob("runtime-rollouts", "*/5 * * * * *", () => this.tick());
        scheduleService.scheduleJob("replication-slots", "*/5 * * * *", () => postgresWalStreamService.dropLeftSlots());
        scheduleService.scheduleJob("runtime-deployments", "* * * * *", () => this.reconcileDeployments());
        scheduleService.scheduleJob("compute-status", "*/15 * * * * *", () => computeStatusService.refresh());
        scheduleService.scheduleJob("cron-job-placement", "*/10 * * * * *", () => this.placeCronJobs());
        scheduleService.scheduleJob("volume-moves", "*/10 * * * * *", () => volumeMoveService.reconcileOpen());
        scheduleService.scheduleJob("deployment-sealing", "*/10 * * * * *", () =>
            deploymentSealingService.sealMissing(),
        );
        scheduleService.scheduleJob("replica-spread", "*/30 * * * * *", () => replicaSpreadService.rebalanceAll());
        scheduleService.scheduleJob("app-events-prune", "23 * * * *", () => appEventService.prune());
        scheduleService.scheduleJob("postgres-upgrades", "*/10 * * * * *", () =>
            postgresUpgradeService.reconcileOpen(),
        );
        scheduleService.scheduleJob("server-loss-recoveries", "*/10 * * * * *", () => this.recoverLostServers());
    }

    async recoverLostServers() {
        await runSteps({
            "[Server loss] The databases' owners were not settled.": () => volumeRelocationService.reconcileOwnership(),
            "[Server loss] The open recoveries did not advance.": () => volumeRelocationService.reconcileOpen(),
        });
    }

    /** Releases the Computes a control-plane restore held once every Server reported. */
    async placeCronJobs() {
        await runSteps({
            "[Restore] The held Computes were not checked.": () => controlPlaneRestoreService.releaseAdopted(),
            "[Cron jobs] The jobs were not placed.": () => cronJobPlacementService.reconcileAll(),
        });
    }

    /** Asked during a pass, it runs once more after it. */
    follow(appId: string): Promise<void> {
        const current = this.following.get(appId);
        if (current) {
            this.again.add(appId);
            return current;
        }
        const run = this.passes(appId).finally(() => this.following.delete(appId));
        this.following.set(appId, run);
        return run;
    }

    /** Undefined `replicaIds` means any of its Replicas. */
    async replicasChanged(serverId: string, replicaIds?: string[]) {
        const [apps, stopped] = await Promise.all([
            rolloutService.openAppsOf(serverId, replicaIds),
            rolloutService.stoppedAppsOf(serverId, replicaIds),
        ]);
        await Promise.all([...apps.map((appId) => this.follow(appId)), this.appsStopped(stopped)]);
    }

    /** What changes a Volume waits for its Apps' containers to stop, while they are down. */
    private async appsStopped(appIds: string[]) {
        if (appIds.length === 0) return;
        await Promise.all([
            volumeRestoreService.appsStopped(appIds),
            volumeMoveService.appsStopped(appIds),
            postgresUpgradeService.appsStopped(appIds),
        ]);
    }

    /**
     * A Server that joined gets what may run there, and the Apps a restore or a move stopped wait for their Server's
     * Agent; undefined `serverId` means any Server.
     */
    async serverConnected(serverId?: string) {
        await Promise.all([
            deploymentSealingService.sealMissing(serverId),
            volumeRestoreService.serverConnected(serverId),
            volumeMoveService.serverConnected(serverId),
        ]);
    }

    async tick() {
        await runSteps({
            "[Rollout] The open rollouts were not followed.": async () =>
                Promise.all((await rolloutService.openApps()).map((appId) => this.follow(appId))),
            "[Drain] Replicas were not moved off their Servers.": () => drainService.relocateAll(),
            "[Rollout] The rollouts were not tidied.": () => rolloutService.tidy(),
            "[Pooler] The connection poolers were not tidied.": () => this.tidyPoolers(),
            "[WalStream] The WAL streams were not tidied.": () => postgresWalStreamService.tidy(),
        });
    }

    /** A pooled database without a pooler of the current spec beside it (its first start, a move, a release) gets one. */
    async tidyPoolers() {
        await eachApart(
            await connectionPoolerService.tidy(),
            1,
            (appId) => `[Pooler] App ${appId}'s pooler was not started.`,
            async (appId) => connectionPoolerService.reconcile(await appService.getExtendedForExecution(appId)),
        );
    }

    private async passes(appId: string) {
        do {
            this.again.delete(appId);
            const rollBack = await rolloutService.follow(appId).catch((error: unknown) => {
                console.error(`[Rollout] The rollout of App ${appId} did not advance.`, error);
                return [];
            });
            await eachApart(
                rollBack,
                1,
                (deploymentId) => `[Rollout] App ${appId} was not rolled back from Deployment ${deploymentId}.`,
                (deploymentId) => deploymentCancelService.rollBackStopped(appId, deploymentId),
            );
        } while (this.again.has(appId));
    }

    async reconcileDeployments() {
        const computes = await dataAccess.client.compute.findMany({ where: DEPLOYING_COMPUTES, select: { id: true } });
        for (const { id: computeId } of computes) {
            try {
                await appService.reconcileDeploymentsForCompute(computeId, { includeBuilding: false });
                await appService.resumeBuildWaiters({
                    app: { environment: { computeId } },
                    buildWaitsFor: { status: { notIn: ["PENDING", "BUILDING"] } },
                });
                await stackDeploymentRunner.reconcile(computeId);
            } catch (error) {
                console.error(`[Rollout] Deployments of Compute ${computeId} were not reconciled.`, error);
            }
        }
    }
}

const runtimeReconcilerService = new RuntimeReconcilerService();
export default runtimeReconcilerService;

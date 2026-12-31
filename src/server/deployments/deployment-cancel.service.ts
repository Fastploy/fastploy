import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import { type DeploymentOrigin, runsEarlierDeployment } from "@/shared/model/deployment-info.model";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import databaseUpgradeService from "../apps/database-upgrade.service";
import buildService from "../builds/build.service";
import githubDeploymentService from "../connections/github-deployment.service";
import rolloutService from "../runtime/rollout.service";
import { rolloutSignal } from "../signals/rollout.signal";
import { recordedErrorMessage } from "../utils/api-response.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { ensureCreateAppInProject, ensureKeyScope, type RequesterIdentity } from "../utils/shared-authorization.utils";
import appDeploymentService from "./app-deployment.service";
import { dlog } from "./deployment-logs.service";

/** Queued, waiting for the App or a Compute, or building: nothing of it runs yet. */
const UNSTARTED = ["PENDING", "BUILDING"];
const OPEN = [...UNSTARTED, "DEPLOYING"];
const ENDED: Record<string, string> = {
    APPLIED: "This Deployment already finished.",
    ERROR: "This Deployment already failed.",
    SUPERSEDED: "A newer Deployment already replaced this one.",
    CANCELLED: "This Deployment is already cancelled.",
};

/** The Deployment ended before it could be cancelled: there is nothing left to cancel. */
class DeploymentEndedException extends ServiceException {}

/**
 * Every step holds the App's deploy lock, so a cancellation never races a run of the same App, and every status change
 * is conditional, so a rollout that finishes as it is cancelled ends one way only.
 */
class DeploymentCancelService {
    async cancel(appId: string, deploymentId: string, cancelledBy: string): Promise<void> {
        const request = await dataAccess.client.appDeployment.findFirst({
            where: { id: deploymentId, appId },
            select: { status: true },
        });
        if (!request) throw new ApiNotFoundException();
        if (request.status === "DEPLOYING") return this.cancelRollout(appId, deploymentId, cancelledBy);
        if (!UNSTARTED.includes(request.status))
            throw new DeploymentEndedException(ENDED[request.status] ?? "This Deployment already ended.");
        // It started its rollout meanwhile: that is what gets cancelled.
        if (!(await appDeploymentService.markCancelled(appId, deploymentId, cancelledBy, UNSTARTED)))
            return this.cancel(appId, deploymentId, cancelledBy);
        await this.cancelled(appId, deploymentId, cancelledBy);
        // A run still working on it finishes its step first; what it started is undone once it frees the App.
        void appDeploymentService
            .withAppLock(appId, () => this.undoStarted(appId, deploymentId, cancelledBy))
            .catch(async (error: unknown) => {
                console.error(`[Cancel] Deployment ${deploymentId} could not be undone.`, error);
                await dlog(deploymentId, `[WARN] Stopping what it started failed: ${recordedErrorMessage(error)}`);
            });
    }

    /** One no open Deployment waits for stops alone. */
    async cancelBuild(appId: string, buildName: string, cancelledBy: string) {
        const build = await dataAccess.client.appDeployment.findFirst({
            where: { appId, buildJobName: buildName, buildState: { not: null } },
            select: { id: true, status: true },
        });
        if (!build) return;
        if (UNSTARTED.includes(build.status)) return this.cancel(appId, build.id, cancelledBy);
        await buildService.cancelBuild(build.id);
    }

    /** The watcher that would finish it finds it cancelled. */
    private async cancelRollout(appId: string, deploymentId: string, cancelledBy: string) {
        await appDeploymentService.withAppLock(appId, async () => {
            if (!(await appDeploymentService.markCancelled(appId, deploymentId, cancelledBy, ["DEPLOYING"]))) {
                const now = await dataAccess.client.appDeployment.findUnique({
                    where: { id: deploymentId },
                    select: { status: true },
                });
                throw new DeploymentEndedException(ENDED[now?.status ?? ""] ?? "This Deployment already ended.");
            }
            if (await this.rolledOutLast(appId, deploymentId))
                await this.putPreviousBack(appId, deploymentId, cancelledBy);
        });
        await this.cancelled(appId, deploymentId, cancelledBy);
    }

    private async cancelled(appId: string, deploymentId: string, cancelledBy: string) {
        await dlog(deploymentId, `Cancelled by ${cancelledBy}.`);
        const upgradeId = await databaseUpgradeService.startsWith(deploymentId);
        // Never awaited: the version it goes back to deploys once a run still working on this one frees the App.
        if (upgradeId)
            void databaseUpgradeService
                .reconcile(upgradeId)
                .catch((error: unknown) =>
                    console.error("[Cancel] A database upgrade did not go back yet; it retries.", { upgradeId, error }),
                );
        void githubDeploymentService.reportAppDeployment(deploymentId);
        await this.announce(appId);
    }

    private async undoStarted(appId: string, deploymentId: string, cancelledBy: string) {
        await buildService.cancelBuild(deploymentId);
        if (!(await this.rolledOutLast(appId, deploymentId))) return;
        await this.putPreviousBack(appId, deploymentId, cancelledBy);
        await this.announce(appId);
    }

    /** No newer one started since. */
    private async rolledOutLast(appId: string, deploymentId: string) {
        const newest = await dataAccess.client.rollout.findFirst({
            where: { appId },
            orderBy: { startedAt: "desc" },
            select: { deploymentId: true },
        });
        return newest?.deploymentId === deploymentId;
    }

    /** When that fails, the cancelled version goes on. */
    private async putPreviousBack(appId: string, deploymentId: string, cancelledBy: string) {
        if (await databaseUpgradeService.startsWith(deploymentId)) return;
        try {
            const origin = { trigger: "cancel", triggeredBy: cancelledBy } as const;
            if (!(await this.runPrevious(appId, deploymentId, origin))) await this.stopFirst(appId, deploymentId);
        } catch (error) {
            await this.goOn(appId, deploymentId, error);
        }
    }

    /**
     * Only while the App still runs the failed Deployment, and only if it is still the newest request once the roll
     * back's transaction holds the App: a newer request is never replaced. A rollback never rolls back in turn, so a
     * version that cannot run in the Environment ends there instead of rolling back again and again.
     */
    async rollBackStopped(appId: string, deploymentId: string) {
        await appDeploymentService
            .withAppLock(appId, async () => {
                const failed = await dataAccess.client.appDeployment.findUnique({
                    where: { id: deploymentId },
                    select: { trigger: true },
                });
                if (runsEarlierDeployment(failed?.trigger) || !(await this.rolledOutLast(appId, deploymentId))) return;
                if (await databaseUpgradeService.startsWith(deploymentId)) return;
                const origin = { trigger: "rollback", triggeredBy: null } as const;
                const guard = (tx: Prisma.TransactionClient) => this.stillNewest(tx, appId, deploymentId);
                if (await this.runPrevious(appId, deploymentId, origin, guard)) await this.announce(appId);
            })
            .then(() =>
                dataAccess.client.rollout.updateMany({
                    where: { appId, deploymentId, rollbackPending: true },
                    data: { rollbackPending: false },
                }),
            )
            .catch(async (error: unknown) => {
                console.error(`[Rollout] Deployment ${deploymentId} could not be rolled back.`, error);
                await dlog(deploymentId, `[WARN] Rolling back failed: ${recordedErrorMessage(error)}`);
            });
    }

    /**
     * Read once the transaction holds the App's lock, which every request's reservation takes too, so none slips in
     * between.
     */
    private async stillNewest(tx: Prisma.TransactionClient, appId: string, deploymentId: string) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${appId}, 0))`;
        const newest = await tx.appDeployment.findFirst({
            where: { appId },
            orderBy: { sequence: "desc" },
            select: { id: true },
        });
        if (newest?.id === deploymentId) {
            const app = await tx.app.findUniqueOrThrow({ where: { id: appId }, select: { desiredState: true } });
            return app.desiredState !== "STOPPED";
        }
        await dlog(deploymentId, "A newer Deployment was requested meanwhile, so this one does not roll the App back.");
        return false;
    }

    /**
     * A new Deployment of its settings, image and variables, so its Service ports, AppDomains, Volumes, autoscaler and
     * Cron jobs come back with its Replicas. False when none finished, or `guard` refused.
     */
    private async runPrevious(
        appId: string,
        deploymentId: string,
        origin: DeploymentOrigin,
        guard?: (tx: Prisma.TransactionClient) => Promise<boolean>,
    ) {
        const previous = await dataAccess.client.appDeployment.findFirst({
            where: { appId, status: "APPLIED", id: { not: deploymentId } },
            orderBy: { sequence: "desc" },
            select: { id: true },
        });
        if (!previous) return false;
        const rollbackId = crypto.randomUUID();
        const reserved = await dataAccess.client.$transaction(
            async (tx) => {
                if (guard && !(await guard(tx))) return false;
                await appDeploymentService.reserveRetryInTransaction(tx, appId, previous.id, rollbackId, origin);
                return true;
            },
            { timeout: 60_000 },
        );
        if (!reserved) return false;
        await appService.requestDeploy(appId, false, rollbackId);
        await dlog(deploymentId, `Rolling back to Deployment ${previous.id} as Deployment ${rollbackId}.`);
        return true;
    }

    /** Nothing ran before: like a stop, the Replicas go and the AppDomains stay. */
    private async stopFirst(appId: string, deploymentId: string) {
        await rolloutService.stopAll(appId);
        await dlog(deploymentId, "Nothing ran before this Deployment, so the App is not running now.");
    }

    /** The cancelled version still runs: its rollout goes on, followed again, and the cancellation fails. */
    private async goOn(appId: string, deploymentId: string, error: unknown): Promise<never> {
        await appDeploymentService.reopenCancelledRollout(appId, deploymentId);
        await rolloutSignal.publish({ appId, deploymentId });
        throw new ServiceException(
            `The Deployment could not be cancelled and rolls out on: ${recordedErrorMessage(error)}`,
        );
    }

    /** Their status may show the cancelled build or request. */
    private async announce(appId: string) {
        liveChanges.publish({ topic: "app", id: appId });
    }

    /** Needs the access that applies a Stack. Returns its ID. */
    async cancelStack(identity: RequesterIdentity, stackId: string, cancelledBy: string) {
        const stack = await dataAccess.client.stack.findFirst({
            where: { id: stackId, organizationId: identity.session.organizationId },
            select: { projectId: true, environmentId: true },
        });
        if (!stack) throw new ApiNotFoundException();
        await ensureCreateAppInProject(identity, stack.projectId);
        ensureKeyScope(identity, "DEPLOY", stack);
        const running = await dataAccess.client.stackDeployment.findFirst({
            where: { stackId, status: { in: ["PENDING", "DEPLOYING"] } },
            orderBy: { createdAt: "desc" },
            select: { id: true, apps: { select: { deploymentId: true } } },
        });
        if (!running) throw new ServiceException("Nothing is deploying in this Stack.");
        const cancelled = { status: "CANCELLED", errorMessage: `Cancelled by ${cancelledBy}.`, finishedAt: new Date() };
        // Services not started yet end cancelled, not failed, before cancelling a member ends the runner, which
        // closes those still waiting as not deployed.
        await dataAccess.client.stackDeploymentApp.updateMany({
            where: { stackDeploymentId: running.id, status: "PENDING" },
            data: cancelled,
        });
        const open = await dataAccess.client.appDeployment.findMany({
            where: { id: { in: running.apps.map(({ deploymentId }) => deploymentId) }, status: { in: OPEN } },
            select: { id: true, appId: true, status: true },
        });
        const cancelAll = (items: typeof open) =>
            Promise.allSettled(items.map((item) => this.cancel(item.appId, item.id, cancelledBy)));
        // Queued Apps first, so the Stack starts none of them, then those under way.
        const results = await cancelAll(open.filter(({ status }) => status === "PENDING")).then(async (queued) => [
            ...queued,
            ...(await cancelAll(open.filter(({ status }) => status !== "PENDING"))),
        ]);
        // A Stack deployment not started yet ends here; a running one ends when its runner sees the cancellation.
        await dataAccess.client.stackDeployment.updateMany({
            where: { id: running.id, status: "PENDING" },
            data: cancelled,
        });
        liveChanges.publish({ topic: "stack", id: stackId });
        // A member that finished or failed meanwhile has nothing left to cancel.
        const failed = results.find(
            (result) => result.status === "rejected" && !(result.reason instanceof DeploymentEndedException),
        );
        if (failed?.status === "rejected") throw failed.reason;
        return running.id;
    }
}

const deploymentCancelService = new DeploymentCancelService();
export default deploymentCancelService;

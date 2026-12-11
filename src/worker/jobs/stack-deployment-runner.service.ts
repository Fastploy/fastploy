import { setTimeout as delay } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import githubAppService from "@/server/connections/github-app.service";
import githubDeploymentService from "@/server/connections/github-deployment.service";
import fileApplyService from "@/server/stacks/file/file-apply.service";
import { recordedErrorMessage } from "@/server/utils/api-response.utils";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { liveChanges } from "@/server/utils/live-changes.utils";
import { tryWithSessionLock } from "@/server/utils/pg-lock.utils";
import type { StackSpec } from "@/shared/model/stack.model";
import { stackDependencyLayers } from "@/shared/utils/stack-dependency.utils";

/**
 * Only for a Deployment whose end was lost: its build ends by its own limit, and its rollout by its deadline, which
 * the Backup before its migration and an image on its way to a Server hold open for a day each.
 */
const WAIT_HOURS = 48;

/** A member's Deployment someone cancelled, which cancels the Stack deployment: nothing after it deploys. */
class DeploymentCancelledError extends Error {}

/** Cancelled, the Apps keep what they ran; failed, the Stack says why. */
function stoppedState(error: unknown, message: string) {
    if (error instanceof DeploymentCancelledError)
        return { status: "CANCELLED", lifecycleStatus: "RUNNING", lifecycleError: null };
    return { status: "ERROR", lifecycleStatus: "ERROR", lifecycleError: message };
}

/** A fastploy.yaml failure names the command that shows its log. */
function stoppedMember(error: unknown, serviceName: string, file: boolean) {
    const message = recordedErrorMessage(error);
    if (error instanceof DeploymentCancelledError)
        return { data: { status: "CANCELLED", errorMessage: message }, error };
    const next = file ? ` Run fastploy logs ${serviceName} --deployment for its log.` : "";
    return {
        data: { status: "ERROR", errorMessage: `${message}${next}` },
        error: new Error(`${serviceName}: ${message}`),
    };
}

type RunningDeployment = Prisma.StackDeploymentGetPayload<{
    include: { stack: true; release: true; apps: { include: { stackMember: true } } };
}>;

class StackDeploymentRunnerService {
    private running = new Set<string>();

    private async updateMember(stackId: string, memberId: string, data: Prisma.StackDeploymentAppUpdateInput) {
        await dataAccess.client.stackDeploymentApp.update({ where: { id: memberId }, data });
        liveChanges.publish({ topic: "stack", id: stackId });
    }

    /** Including those a stopped worker left deploying. */
    async reconcile(computeId: string) {
        const pending = await dataAccess.client.stackDeployment.findMany({
            where: { status: { in: ["PENDING", "DEPLOYING"] }, stack: { environment: { computeId } } },
            select: { id: true },
        });
        for (const { id } of pending) void this.run(id, { resume: true });
    }

    /** Such as those signalled while the worker was not listening. */
    async runQueued() {
        const queued = await dataAccess.client.stackDeployment.findMany({
            where: { status: "PENDING" },
            select: { id: true },
            orderBy: { createdAt: "asc" },
        });
        for (const { id } of queued) void this.run(id);
    }

    /**
     * `PENDING` becomes `DEPLOYING` in one update, so no two processes both run it. `resume` also takes one already
     * `DEPLOYING`, which only the active worker's reconcile does.
     */
    async run(stackDeploymentId: string, { resume = false } = {}) {
        if (this.running.has(stackDeploymentId)) return;
        this.running.add(stackDeploymentId);
        try {
            // A worker that lost its lock may run it a moment longer: only the holder of this lock runs it.
            await tryWithSessionLock(`fastploy:stack-deployment:${stackDeploymentId}`, (signal) =>
                this.runClaimed(stackDeploymentId, resume, signal),
            );
        } catch (error) {
            // It runs detached: a failure to take or keep its lock must not end the worker's process.
            console.error(
                `[StackDeployment] Stack deployment ${stackDeploymentId} did not run; the next reconcile retries it.`,
                error,
            );
        } finally {
            this.running.delete(stackDeploymentId);
        }
    }

    private async runClaimed(stackDeploymentId: string, resume: boolean, signal: AbortSignal) {
        try {
            const deployment = await dataAccess.client.stackDeployment.findUniqueOrThrow({
                where: { id: stackDeploymentId },
                include: {
                    stack: true,
                    release: true,
                    apps: { include: { stackMember: true }, orderBy: { sortOrder: "asc" } },
                },
            });
            if (!["PENDING", "DEPLOYING"].includes(deployment.status)) return;
            const spec = JSON.parse(CryptoUtils.decrypt(deployment.release.encryptedSpec)) as StackSpec;
            const claimed = await dataAccess.client.$transaction(async (tx) => {
                const { count } = await tx.stackDeployment.updateMany({
                    where: { id: stackDeploymentId, status: { in: resume ? ["PENDING", "DEPLOYING"] : ["PENDING"] } },
                    data: { status: "DEPLOYING", startedAt: deployment.startedAt ?? new Date(), errorMessage: null },
                });
                if (count === 0) return false;
                await tx.stack.update({
                    where: { id: deployment.stackId },
                    data: { lifecycleStatus: "DEPLOYING", desiredState: "RUNNING", lifecycleError: null },
                });
                return true;
            });
            if (!claimed) return;
            liveChanges.publish({ topic: "stack", id: deployment.stackId });
            void githubDeploymentService.reportStackDeployment(stackDeploymentId);
            const layers = stackDependencyLayers(spec);
            for (const layer of layers) {
                // Another worker may run this deployment once its lock is lost.
                signal.throwIfAborted();
                const results = await Promise.allSettled(
                    layer.map((serviceName) => this.deployMember(deployment, spec, serviceName)),
                );
                const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
                if (failed) throw failed.reason;
            }
            await dataAccess.client.$transaction([
                dataAccess.client.stackDeployment.update({
                    where: { id: stackDeploymentId },
                    data: { status: "DEPLOYED", finishedAt: new Date() },
                }),
                dataAccess.client.stack.update({
                    where: { id: deployment.stackId },
                    data: { lifecycleStatus: "RUNNING", desiredState: "RUNNING", lifecycleError: null },
                }),
            ]);
        } catch (error) {
            // With its lock lost, the worker now holding it records how it ends.
            if (signal.aborted) throw error;
            const message = recordedErrorMessage(error);
            const deployment = await dataAccess.client.stackDeployment.findUnique({
                where: { id: stackDeploymentId },
                select: { stackId: true },
            });
            if (deployment) {
                const { status, lifecycleStatus, lifecycleError } = stoppedState(error, message);
                await dataAccess.client.$transaction([
                    dataAccess.client.stackDeployment.update({
                        where: { id: stackDeploymentId },
                        data: { status, errorMessage: message, finishedAt: new Date() },
                    }),
                    dataAccess.client.stack.update({
                        where: { id: deployment.stackId },
                        data: { lifecycleStatus, lifecycleError },
                    }),
                ]);
                await this.closeUnstarted(
                    deployment.stackId,
                    stackDeploymentId,
                    message,
                    error instanceof DeploymentCancelledError,
                );
            }
        } finally {
            await this.announce(stackDeploymentId);
            void githubDeploymentService.reportStackDeployment(stackDeploymentId);
        }
    }

    /** So its Deployments read as the commit rather than "Deploy". */
    private async commitMessage({ stack }: RunningDeployment, sha: string) {
        const { githubAppInstallationId, githubRepositoryId, githubRepositoryOwner, githubRepositoryName } = stack;
        if (!githubAppInstallationId || !githubRepositoryId || !githubRepositoryOwner || !githubRepositoryName)
            return "";
        return githubAppService.commitMessage(
            stack.organizationId,
            { githubAppInstallationId, githubRepositoryId, githubRepositoryOwner, githubRepositoryName },
            sha,
        );
    }

    /** A failure names the service and why, and for a fastploy.yaml the command that shows its log. */
    private async deployMember(deployment: RunningDeployment, spec: StackSpec, serviceName: string) {
        const child = deployment.apps.find(({ stackMember }) => stackMember.serviceName === serviceName);
        const service = spec.services.find(({ name }) => name === serviceName);
        if (!service) throw new Error(`Missing deployment mapping for ${serviceName}.`);
        // A fastploy.yaml release deploys only what changed; the others keep running.
        if (!child || child.status === "DEPLOYED") return;
        const file = deployment.stack.configurationMode === "FILE";
        try {
            await this.updateMember(deployment.stackId, child.id, {
                status: file && service.build ? "BUILDING" : "DEPLOYING",
                startedAt: new Date(),
                errorMessage: null,
            });
            // A fastploy.yaml release builds the commit it was planned from, not a later push. An image an earlier
            // Deployment built from that commit and the same build inputs is reused, also another Environment's.
            const commitSha = file && service.build ? deployment.release.sourceCommitSha : null;
            await appService.buildAndDeploy(
                child.appId,
                false,
                child.deploymentId,
                commitSha
                    ? { gitCommitHash: commitSha, gitCommitMessage: await this.commitMessage(deployment, commitSha) }
                    : undefined,
            );
            const failure = await this.waitForDeployment(child.deploymentId, serviceName);
            if (failure) throw new Error(failure);
            // Services that reference a database deploy after it, once its extensions exist.
            if (file) await fileApplyService.prepareDatabase(child.appId, service.extensions ?? []);
            await this.updateMember(deployment.stackId, child.id, { status: "DEPLOYED", finishedAt: new Date() });
        } catch (error) {
            const stopped = stoppedMember(error, serviceName, file);
            await this.updateMember(deployment.stackId, child.id, { ...stopped.data, finishedAt: new Date() });
            throw stopped.error;
        }
    }

    /**
     * Members a failure stopped before they started are closed with the reason instead of staying queued or deploying
     * out of order later. A cancel is not a failure: what never started reads as cancelled.
     */
    private async closeUnstarted(stackId: string, stackDeploymentId: string, reason: string, cancelled: boolean) {
        const unstarted = await dataAccess.client.stackDeploymentApp.findMany({
            where: { stackDeploymentId, status: "PENDING" },
            select: { deploymentId: true },
        });
        if (unstarted.length === 0) return;
        const errorMessage = `Not deployed: ${reason}`;
        const status = cancelled ? "CANCELLED" : "ERROR";
        await dataAccess.client.$transaction([
            dataAccess.client.stackDeploymentApp.updateMany({
                where: { stackDeploymentId, status: "PENDING" },
                data: { status, errorMessage, finishedAt: new Date() },
            }),
            dataAccess.client.appDeployment.updateMany({
                where: { id: { in: unstarted.map(({ deploymentId }) => deploymentId) }, status: "PENDING" },
                data: { status, errorMessage },
            }),
        ]);
        liveChanges.publish({ topic: "stack", id: stackId });
    }

    private async announce(stackDeploymentId: string) {
        const deployment = await dataAccess.client.stackDeployment.findUnique({
            where: { id: stackDeploymentId },
            select: { stackId: true, stack: { select: { projectId: true } } },
        });
        if (!deployment) return;
        liveChanges.publish({ topic: "stack", id: deployment.stackId, projectId: deployment.stack.projectId });
    }

    /**
     * The rollout monitor, the build watch and a newer request each end it. Undefined once every Replica runs it,
     * otherwise why not.
     */
    private async waitForDeployment(deploymentId: string, serviceName: string): Promise<string | undefined> {
        const deadline = Date.now() + WAIT_HOURS * 60 * 60_000;
        while (Date.now() < deadline) {
            const record = await dataAccess.client.appDeployment.findUnique({
                where: { id: deploymentId },
                select: { status: true, errorMessage: true, cancelledBy: true },
            });
            if (record?.status === "APPLIED") return undefined;
            if (record?.status === "CANCELLED")
                throw new DeploymentCancelledError(`${serviceName}: cancelled by ${record.cancelledBy ?? "someone"}.`);
            if (record?.status === "ERROR") return record.errorMessage ?? "The deployment failed.";
            if (!record || record.status === "SUPERSEDED")
                return "A newer deployment of this service replaced this one before it finished.";
            await delay(2_000);
        }
        return `The deployment did not finish within ${WAIT_HOURS} hours.`;
    }
}

const stackDeploymentRunner = new StackDeploymentRunnerService();

export { StackDeploymentRunnerService };
export default stackDeploymentRunner;

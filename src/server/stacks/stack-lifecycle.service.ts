import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { StackSpec } from "@/shared/model/stack.model";
import { stackDependencyLayers } from "@/shared/utils/stack-dependency.utils";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import appDeletionService from "../apps/app-deletion.service";
import { assertNoDatabaseBackup } from "../backups/backup-policy.utils";
import deploymentService from "../deployments/deployment.service";
import netConfigService from "../runtime/net-config.service";
import { stackLifecycleSignal } from "../signals/stack-lifecycle.signal";
import { recordedErrorMessage } from "../utils/api-response.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { tryWithSessionLock } from "../utils/pg-lock.utils";

const BUSY_STATUSES = ["DEPLOYING", "STARTING", "STOPPING", "RESTARTING", "DELETING"];
const LIFECYCLE_STATUS = {
    START: "STARTING",
    STOP: "STOPPING",
    RESTART: "RESTARTING",
    DELETE: "DELETING",
} as const;
type LifecycleType = keyof typeof LIFECYCLE_STATUS;

type LifecycleContext = Awaited<ReturnType<StackLifecycleService["getContext"]>>;

/**
 * A request queues the operation as a `PENDING` row; the worker claims and runs it, and resumes what was interrupted
 * when it starts.
 */
class StackLifecycleService {
    /** The claim keeps other processes from running them. */
    private running = new Set<string>();

    /** Only the worker. */
    async reconcile() {
        const operations = await dataAccess.client.stackLifecycleOperation.findMany({
            where: { status: { in: ["PENDING", "RUNNING"] } },
            select: { id: true },
            orderBy: { createdAt: "asc" },
        });
        for (const { id } of operations) void this.run(id, { resume: true });
    }

    stop(organizationId: string, stackId: string) {
        return this.enqueue(organizationId, stackId, "STOP");
    }

    start(organizationId: string, stackId: string) {
        return this.enqueue(organizationId, stackId, "START");
    }

    restart(organizationId: string, stackId: string) {
        return this.enqueue(organizationId, stackId, "RESTART");
    }

    delete(organizationId: string, stackId: string, confirmationName: string) {
        return this.enqueue(organizationId, stackId, "DELETE", confirmationName);
    }

    /** `PENDING` becomes `RUNNING` in one update, so no two processes both run it. Only the worker. */
    async run(operationId: string, { resume = false } = {}) {
        if (this.running.has(operationId)) return;
        this.running.add(operationId);
        try {
            // A worker that lost its lock may run it a moment longer: only the holder of this lock runs it.
            await tryWithSessionLock(`fastploy:stack-lifecycle:${operationId}`, (signal) =>
                this.runClaimed(operationId, resume, signal),
            );
        } catch (error) {
            // It runs detached: a failure to take or keep its lock must not end the worker's process.
            console.error(
                `[StackLifecycle] Stack operation ${operationId} did not run; the next reconcile retries it.`,
                error,
            );
        } finally {
            this.running.delete(operationId);
        }
    }

    private async runClaimed(operationId: string, resume: boolean, signal: AbortSignal) {
        let cacheContext: { id: string; projectId: string } | undefined;
        try {
            const operation = await dataAccess.client.stackLifecycleOperation.findUnique({
                where: { id: operationId },
                include: {
                    stack: {
                        include: {
                            drafts: { where: { status: "READY" }, orderBy: { createdAt: "desc" }, take: 1 },
                            releases: { orderBy: { version: "desc" }, take: 1 },
                            members: { orderBy: { sortOrder: "asc" } },
                            deployments: {
                                where: { status: { in: ["PENDING", "DEPLOYING"] } },
                                select: { id: true },
                            },
                        },
                    },
                },
            });
            if (!operation) return;
            const claimed = await dataAccess.client.stackLifecycleOperation.updateMany({
                where: { id: operationId, status: { in: resume ? ["PENDING", "RUNNING"] : ["PENDING"] } },
                data: { status: "RUNNING", startedAt: operation.startedAt ?? new Date(), errorMessage: null },
            });
            if (claimed.count === 0) return;
            cacheContext = { id: operation.stack.id, projectId: operation.stack.projectId };
            const context = this.toContext(operation.stack);

            if (operation.type === "DELETE") {
                await this.deleteStack(context, signal);
                return;
            }
            if (operation.type === "STOP") await this.stopApps(context, signal);
            if (operation.type === "START") await this.startApps(context, signal);
            if (operation.type === "RESTART") await this.restartApps(context, signal);

            const lifecycleStatus = operation.type === "STOP" ? "STOPPED" : "RUNNING";
            await dataAccess.client.$transaction([
                dataAccess.client.stack.update({
                    where: { id: context.id },
                    data: {
                        lifecycleStatus,
                        desiredState: operation.requestedDesiredState,
                        lifecycleError: null,
                    },
                }),
                dataAccess.client.stackLifecycleOperation.update({
                    where: { id: operationId },
                    data: { status: "COMPLETED", finishedAt: new Date(), errorMessage: null },
                }),
            ]);
        } catch (error) {
            // With its lock lost, the worker now holding it records how it ends.
            if (signal.aborted) throw error;
            const message = recordedErrorMessage(error);
            const operation = await dataAccess.client.stackLifecycleOperation.findUnique({
                where: { id: operationId },
                select: { stackId: true, requestedDesiredState: true },
            });
            if (operation) {
                await dataAccess.client.$transaction([
                    dataAccess.client.stack.update({
                        where: { id: operation.stackId },
                        data: {
                            lifecycleStatus: "ERROR",
                            desiredState: operation.requestedDesiredState,
                            lifecycleError: message,
                        },
                    }),
                    dataAccess.client.stackLifecycleOperation.update({
                        where: { id: operationId },
                        data: { status: "ERROR", errorMessage: message, finishedAt: new Date() },
                    }),
                ]);
            }
        } finally {
            if (cacheContext) this.revalidate(cacheContext);
        }
    }

    private async enqueue(organizationId: string, stackId: string, type: LifecycleType, confirmationName?: string) {
        const context = await this.getContext(organizationId, stackId);
        if (type === "DELETE" && confirmationName !== context.name) {
            throw new ServiceException("Enter the Stack name exactly to confirm.");
        }
        if (type === "RESTART" && context.desiredState === "STOPPED") {
            throw new ServiceException("Start the Stack before restarting it.");
        }
        if (type !== "DELETE" && context.members.length === 0) {
            throw new ServiceException("Deploy the Stack first.");
        }
        if (context.deployments.length) throw new ServiceException("A deployment is running. Wait for it to finish.");
        if (BUSY_STATUSES.includes(context.lifecycleStatus)) {
            throw new ServiceException(
                `The Stack is already ${context.lifecycleStatus.toLowerCase()}. Wait for it to finish.`,
            );
        }
        const desiredState = type === "STOP" || type === "DELETE" ? "STOPPED" : "RUNNING";
        const operation = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.stack.updateMany({
                where: { id: stackId, organizationId, lifecycleStatus: context.lifecycleStatus },
                data: {
                    lifecycleStatus: LIFECYCLE_STATUS[type],
                    desiredState,
                    lifecycleError: null,
                    ...(type === "DELETE" ? { autoDeploy: false } : {}),
                },
            });
            if (claimed.count !== 1)
                throw new ServiceException("Another action on these Apps started first. Try again when it finishes.");
            // Check every member before stopping the first dependent. Admission locks the Stack until its run exists.
            if (type === "STOP")
                await assertNoDatabaseBackup(
                    tx,
                    context.members.map((member) => member.appId),
                );
            return tx.stackLifecycleOperation.create({
                data: {
                    stackId,
                    type,
                    requestedDesiredState: desiredState,
                    confirmationName: type === "DELETE" ? confirmationName : null,
                },
            });
        });
        this.revalidate(context);
        await stackLifecycleSignal.publish({ operationId: operation.id });
        return operation;
    }

    async getContext(organizationId: string, stackId: string) {
        const stack = await dataAccess.client.stack.findFirst({
            where: { id: stackId, organizationId },
            include: {
                drafts: { where: { status: "READY" }, orderBy: { createdAt: "desc" }, take: 1 },
                releases: { orderBy: { version: "desc" }, take: 1 },
                members: { orderBy: { sortOrder: "asc" } },
                deployments: { where: { status: { in: ["PENDING", "DEPLOYING"] } }, select: { id: true } },
            },
        });
        if (!stack) throw new ServiceException("Stack not found.");
        return this.toContext(stack);
    }

    private toContext<
        T extends {
            releases: Array<{ encryptedSpec: string }>;
            drafts: Array<{ encryptedSpec: string }>;
        },
    >(stack: T) {
        const encryptedSpec = stack.releases[0]?.encryptedSpec ?? stack.drafts[0]?.encryptedSpec;
        if (!encryptedSpec) throw new ServiceException("Deploy the Stack again first.");
        const spec = JSON.parse(CryptoUtils.decrypt(encryptedSpec)) as StackSpec | null;
        if (!spec) throw new ServiceException("Deploy the Stack again first.");
        return { ...stack, spec };
    }

    // Another worker may run the operation once this one lost its lock.
    private async stopApps(context: LifecycleContext, signal: AbortSignal) {
        for (const layer of stackDependencyLayers(context.spec).reverse()) {
            signal.throwIfAborted();
            await Promise.all((await this.appsForLayer(context, layer)).map((app) => deploymentService.stopApp(app)));
        }
    }

    private async startApps(context: LifecycleContext, signal: AbortSignal) {
        for (const layer of stackDependencyLayers(context.spec)) {
            signal.throwIfAborted();
            await Promise.all((await this.appsForLayer(context, layer)).map((app) => deploymentService.startApp(app)));
        }
    }

    private async restartApps(context: LifecycleContext, signal: AbortSignal) {
        for (const layer of stackDependencyLayers(context.spec)) {
            signal.throwIfAborted();
            await Promise.all(
                (await this.appsForLayer(context, layer)).map((app) => deploymentService.restartApp(app)),
            );
        }
    }

    private async deleteStack(context: LifecycleContext, signal: AbortSignal) {
        const dependentsFirst = stackDependencyLayers(context.spec).reverse();
        const inSpec = new Set(dependentsFirst.flat());
        const membersByName = new Map(context.members.map((member) => [member.serviceName, member]));
        const outsideSpec = context.members.map(({ serviceName }) => serviceName).filter((name) => !inSpec.has(name));
        for (const layer of [...dependentsFirst, outsideSpec]) {
            signal.throwIfAborted();
            await Promise.all(
                layer.map(async (serviceName) => {
                    const member = membersByName.get(serviceName);
                    if (member) await appDeletionService.deleteById(member.appId, { allowStackManaged: true });
                }),
            );
        }
        await dataAccess.client.stack.delete({ where: { id: context.id } });
        // Its aliases go with its members: each Server's resolver stops answering them.
        await netConfigService.publishForEnvironment(context.environmentId);
    }

    private async appsForLayer(context: LifecycleContext, serviceNames: string[]): Promise<AppExtendedModel[]> {
        const members = serviceNames.map((serviceName) => {
            const member = context.members.find((item) => item.serviceName === serviceName);
            if (!member) throw new ServiceException(`${serviceName} hasn't been deployed yet.`);
            return member;
        });
        return Promise.all(members.map(({ appId }) => appService.getExtendedById(appId)));
    }

    private revalidate(context: { id: string; projectId: string }) {
        liveChanges.publish({ topic: "stack", id: context.id, projectId: context.projectId });
    }
}

const stackLifecycleService = new StackLifecycleService();

export default stackLifecycleService;

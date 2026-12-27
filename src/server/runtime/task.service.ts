import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, type Task } from "@prisma/client";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import type { AgentCapability } from "@/shared/agent-protocol/v1/capabilities";
import { type AgentTaskRun, type AgentTaskRunResult, taskRunResultZodModel } from "@/shared/agent-protocol/v1/runtime";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { taskRole } from "../backups/backup-task.utils";
import { ContainerCidrUtils } from "../compute/container-cidr.utils";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import netConfigService from "./net-config.service";
import placementService from "./placement.service";
import { environmentPriority, taskServers } from "./placement.utils";
import runtimeClient from "./runtime-client";
import sealedArtifactService from "./sealed-artifact.service";
import workloadDesiredService from "./workload-desired.service";
import { taskSpec } from "./workload-plan.utils";

/** A Server away longer fails it. */
const START_WITHIN_MS = 15 * 60_000;
/** A task's longest timeout, so a Server that was away meanwhile still stops it. */
const CANCEL_WITHIN_MS = 24 * 60 * 60_000;
export const TASK_OUTPUT_BYTES = 512 * 1024;
const OUTPUT_LINES = 20_000;
/** Past this, its result's own tail stands in. */
const OUTPUT_READ_MS = 20_000;
const POLL_MS = 2_000;

/** What a Server's Agent gets to stop the task `id`, or the scheduled run whose ID names its task there. */
export const cancelWork = (id: string, requestedAt: Date) => ({
    source: id,
    payload: { id },
    deadline: new Date(requestedAt.getTime() + CANCEL_WITHIN_MS),
});

const newTaskId = () => `t${randomBytes(6).toString("hex")}`;

const JOB_SERVER_CLOSED =
    "The Server this cron job runs on cannot run it now: it is not connected, closed to new Replicas, or does not hold this Deployment's variables yet. Try again in a minute.";
const NO_SERVER =
    "No Server of this Compute can run it now: none with the Apps role is connected, open to new Replicas, runs tasks and holds this Deployment's variables. Check the Compute's Servers, then try again.";

type TaskInput = {
    appId: string;
    deploymentId: string;
    source: string;
    command: string;
    timeoutSeconds: number;
    /** It runs on the job's Server, which refuses it while a Run of it goes on. */
    cronJob?: { id: string; serverId: string };
    /** The only Server it can run on. */
    serverId?: string;
};

type OwnContainer<Spec> = { spec: Omit<Spec, "sealed">; bundle: SealedBundle };
type SidecarSpec = AgentTaskRun["sidecars"][number]["spec"];

type OwnTaskInput = {
    appId: string;
    source: string;
    timeoutSeconds: number;
    /**
     * `APP` prefers a Server running the App; `ANY` takes the least loaded; a Server ID is the only one that can, as
     * for the Volume a Volume Backup reads.
     */
    placement: "APP" | "ANY" | { serverId: string };
    needs: AgentCapability[];
    main: OwnContainer<AgentTaskRun["spec"]>;
    sidecars: Array<OwnContainer<SidecarSpec> & { name: string }>;
};

const NO_SERVER_FOR_OWN =
    "No Server of this Compute can run it now: none with the Apps role is connected, open to new Replicas and runs tasks. Check the Compute's Servers, then try again.";

const NO_VOLUME_SERVER_FOR_OWN =
    "The Server that holds this Volume cannot run it now: it is not connected, closed to new Replicas, or its Agent is too old. Check the Server, then try again.";

type TaskEnd = {
    state: "SUCCEEDED" | "FAILED" | "RESTARTING" | "ROLLED_BACK";
    error: string | null;
    output: string | null;
    data: unknown;
};

/** PostgreSQL's text holds no NUL, which a program may print. */
const storable = (output: string) => output.replaceAll("\0", "");

const RECORDED_OUTPUT_BYTES = 16 * 1024;
const keepRecordedEnd = (output: string) => Buffer.from(storable(output)).subarray(-RECORDED_OUTPUT_BYTES).toString();

export function keepOutputEnd(logged: string) {
    const output = storable(logged);
    if (Buffer.byteLength(output) <= TASK_OUTPUT_BYTES) return { output, outputTruncated: false };
    const tail = Buffer.from(output).subarray(-TASK_OUTPUT_BYTES).toString();
    return { output: tail.slice(tail.indexOf("\n") + 1), outputTruncated: true };
}

/** A task goes to one Server once, by its source; its address joins the Compute's Traffic rules while it runs. */
class TaskService {
    async find(source: string) {
        return dataAccess.client.task.findUnique({ where: { source } });
    }

    /** Another call for the same source answers the first one's task. */
    async start(input: TaskInput): Promise<Task> {
        const existing = await this.find(input.source);
        if (existing) return existing;
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: input.appId },
            select: { appType: true, environmentId: true, environment: { select: { type: true, computeId: true } } },
        });
        const spec = await workloadDesiredService.specOf(input.deploymentId);
        if (!spec) throw new ServiceException("This Deployment has nothing to run: deploy the App again.");
        const sealed = await dataAccess.client.sealedArtifact.findMany({
            where: { deploymentId: input.deploymentId },
            select: { serverId: true, hash: true },
        });
        const bundles = new Map(sealed.map(({ serverId, hash }) => [serverId, hash]));
        const sealedOn = new Set(bundles.keys());
        const server = await placementService.withPlacement(app.environment.computeId, async (_tx, state) => {
            const owner = input.cronJob?.serverId ?? input.serverId;
            const servers = owner ? state.servers.filter(({ id }) => id === owner) : state.servers;
            return taskServers(
                input.appId,
                servers,
                state.replicas,
                sealedOn,
                app.appType === "APP" ? "APP" : "DATABASE",
            )[0];
        });
        if (!server) throw new ServiceException(input.cronJob ? JOB_SERVER_CLOSED : NO_SERVER);
        const id = newTaskId();
        const payload: AgentTaskRun = {
            id,
            app: input.appId,
            environment: app.environmentId,
            priority: environmentPriority(app.environment.type),
            spec: taskSpec(spec, input.command, bundles.get(server.id) ?? null),
            timeoutSeconds: input.timeoutSeconds,
            cronJob: input.cronJob?.id ?? null,
            sidecars: [],
            role: "TASK",
        };
        try {
            const task = await dataAccess.client.task.create({
                data: {
                    id,
                    appId: input.appId,
                    environmentId: app.environmentId,
                    source: input.source,
                    serverId: server.id,
                    payload,
                    timeoutSeconds: input.timeoutSeconds,
                },
            });
            signalNodeWork(server.id);
            return task;
        } catch (error) {
            // Another call made it first.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
                return dataAccess.client.task.findUniqueOrThrow({ where: { source: input.source } });
            throw error;
        }
    }

    /** Its bundles are sealed to the one Server it runs on and kept with the task, so they go when it is pruned. */
    async startOwn(input: OwnTaskInput): Promise<Task> {
        const existing = await this.find(input.source);
        if (existing) return existing;
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: input.appId },
            select: { environmentId: true, environment: { select: { type: true, computeId: true } } },
        });
        const keyed = await dataAccess.client.computeNode.findMany({
            where: { computeId: app.environment.computeId },
            select: { id: true },
        });
        const pinned = typeof input.placement === "object" ? input.placement.serverId : undefined;
        const server = await placementService.withPlacement(app.environment.computeId, async (_tx, state) => {
            const able = state.servers.filter(
                ({ id, capabilities }) =>
                    (!pinned || id === pinned) && input.needs.every((need) => capabilities.includes(need)),
            );
            const near = input.placement === "APP" ? input.appId : "";
            return taskServers(near, able, state.replicas, new Set(keyed.map(({ id }) => id)), "FASTPLOY")[0];
        });
        if (!server) throw new ServiceException(pinned ? NO_VOLUME_SERVER_FOR_OWN : NO_SERVER_FOR_OWN);
        const containers = [input.main, ...input.sidecars];
        const sealed = await Promise.all(containers.map(({ bundle }) => sealedArtifactService.seal(server.id, bundle)));
        const id = newTaskId();
        const payload: AgentTaskRun = {
            id,
            app: input.appId,
            environment: app.environmentId,
            priority: environmentPriority(app.environment.type),
            spec: { ...input.main.spec, sealed: sealed[0].hash },
            timeoutSeconds: input.timeoutSeconds,
            cronJob: null,
            sidecars: input.sidecars.map(({ name, spec }, index) => ({
                name,
                spec: { ...spec, sealed: sealed[index + 1].hash },
            })),
            role: taskRole(input.source),
        };
        try {
            const task = await dataAccess.client.$transaction(async (tx) => {
                const created = await tx.task.create({
                    data: {
                        id,
                        appId: input.appId,
                        environmentId: app.environmentId,
                        source: input.source,
                        serverId: server.id,
                        payload,
                        timeoutSeconds: input.timeoutSeconds,
                    },
                });
                await tx.sealedArtifact.createMany({
                    data: sealed.map(({ hash, sealed: bytes }) => ({
                        hash,
                        serverId: server.id,
                        taskId: id,
                        sealed: bytes,
                    })),
                });
                return created;
            });
            signalNodeWork(server.id);
            return task;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
                return dataAccess.client.task.findUniqueOrThrow({ where: { source: input.source } });
            throw error;
        }
    }

    /** One that ended stays as it ended. */
    async cancel(taskId: string) {
        const { count } = await dataAccess.client.task.updateMany({
            where: { id: taskId, finishedAt: null, cancelRequestedAt: null },
            data: { cancelRequestedAt: new Date() },
        });
        const task = count > 0 ? await dataAccess.client.task.findUnique({ where: { id: taskId } }) : null;
        if (task) signalNodeWork(task.serverId);
    }

    /** Each keeps its row, without its App, until it ended. */
    async cancelAllForApp(appId: string) {
        const tasks = await dataAccess.client.task.findMany({
            where: { appId, finishedAt: null },
            select: { id: true },
        });
        for (const { id } of tasks) await this.cancel(id);
    }

    /** `onWait` runs between reads and may stop the wait by throwing, as a cancelled Deployment does. */
    async waitForEnd(taskId: string, onWait: (task: Task) => Promise<void> = async () => undefined, pollMs = POLL_MS) {
        for (;;) {
            const task = await dataAccess.client.task.findUniqueOrThrow({ where: { id: taskId } });
            if (task.finishedAt) return task;
            await onWait(task);
            await delay(pollMs);
        }
    }

    /** The Server keeps it a day; the tail its result carried stands in when the Server cannot be read. */
    async output(task: Task, fallback: string | null) {
        return this.outputOf({ taskId: task.id, environmentId: task.environmentId, serverId: task.serverId }, fallback);
    }

    async outputOf(target: { taskId: string; environmentId: string; serverId: string }, fallback: string | null) {
        const text = await runtimeClient
            .logText(target, { tail: OUTPUT_LINES, signal: AbortSignal.timeout(OUTPUT_READ_MS) })
            .catch((error: unknown) => {
                console.warn(`[Tasks] The output of ${target.taskId} could not be read from its Server.`, error);
                return fallback;
            });
        return text === null ? { output: null, outputTruncated: false } : keepOutputEnd(text);
    }

    async workFor(serverId: string, now: Date) {
        const tasks = await dataAccess.client.task.findMany({
            where: { serverId, finishedAt: null },
            orderBy: { createdAt: "asc" },
            select: { id: true, appId: true, payload: true, createdAt: true, cancelRequestedAt: true },
        });
        return {
            runs: tasks.map(({ id, payload, createdAt, cancelRequestedAt }) => ({
                source: id,
                payload: payload as AgentTaskRun,
                cancelled: cancelRequestedAt !== null,
                deadline: new Date(createdAt.getTime() + START_WITHIN_MS),
            })),
            cancels: tasks
                .filter(({ appId, cancelRequestedAt }) => cancelRequestedAt || !appId)
                .map(({ id, cancelRequestedAt }) => cancelWork(id, cancelRequestedAt ?? now)),
        };
    }

    async recordStarted(taskId: string, data: unknown) {
        const reported = taskRunResultZodModel.parse(data).address;
        const task = await dataAccess.client.task.findUnique({
            where: { id: taskId },
            select: { server: { select: { containerSubnet: true } } },
        });
        const address = ContainerCidrUtils.ownAddress(task?.server.containerSubnet ?? null, reported);
        const { count } = await dataAccess.client.task.updateMany({
            where: { id: taskId, finishedAt: null },
            data: { state: "RUNNING", address, startedAt: new Date() },
        });
        if (count > 0 && address) await this.publishNetwork(taskId);
    }

    async recordEnd(taskId: string, end: TaskEnd) {
        const result = taskRunResultZodModel.safeParse(end.data);
        const data: Partial<AgentTaskRunResult> = result.success ? result.data : {};
        const ended = end.state === "SUCCEEDED" ? "SUCCEEDED" : "FAILED";
        const before = await dataAccess.client.task.findUnique({ where: { id: taskId }, select: { address: true } });
        const { count } = await dataAccess.client.task.updateMany({
            where: { id: taskId, finishedAt: null },
            data: {
                state: ended,
                address: null,
                exitCode: data.exitCode ?? null,
                oomKilled: data.oomKilled ?? false,
                timedOut: data.timedOut ?? false,
                cancelled: data.cancelled ?? false,
                fenced: data.fenced ?? false,
                lost: data.lost ?? false,
                error: ended === "FAILED" ? (end.error ?? "The task failed.") : null,
                output: end.output === null ? null : keepRecordedEnd(end.output),
                finishedAt: new Date(),
            },
        });
        if (count === 0) return undefined;
        if (before?.address) await this.publishNetwork(taskId);
        return dataAccess.client.task.findUniqueOrThrow({ where: { id: taskId } });
    }

    /** Their Servers prune their logs themselves. */
    async prune(before: Date) {
        await dataAccess.client.task.deleteMany({ where: { finishedAt: { lt: before } } });
    }

    private async publishNetwork(taskId: string) {
        const task = await dataAccess.client.task.findUnique({
            where: { id: taskId },
            select: { server: { select: { computeId: true } } },
        });
        if (task) await netConfigService.publish(task.server.computeId);
    }
}

const taskService = new TaskService();
export default taskService;

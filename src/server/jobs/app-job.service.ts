import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { CronExpressionParser } from "cron-parser";
import {
    type AppJobsView,
    type CronJobEditModel,
    DEFAULT_JOB_TIMEOUT_MINUTES,
    JOB_RUN_RETENTION_DAYS,
    MAX_RUNS_LISTED,
} from "@/shared/model/app-job.model";
import { ConflictException, ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appSourceOwnershipService, { type WriteSource } from "../apps/app-source-ownership.service";
import appDeploymentService from "../deployments/app-deployment.service";
import cronJobPlacementService from "../runtime/cron-job-placement.service";
import runtimeClient from "../runtime/runtime-client";
import taskService from "../runtime/task.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { liveChanges } from "../utils/live-changes.utils";
import appJobRunService, { followedUntil } from "./app-job-run.service";

type Db = Prisma.TransactionClient;

/** Databases and previews have no Cron jobs. */
async function jobsApp(db: Db, appId: string) {
    const app = await db.app.findUniqueOrThrow({
        where: { id: appId },
        select: { environmentId: true, appType: true, previewSourceAppId: true },
    });
    assertRunsJobs(app);
    if (app.previewSourceAppId)
        throw new ServiceException("Previews do not run cron jobs. Add them to the original App.");
    return app;
}

async function withKnownErrors<T>(operation: () => Promise<T>): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        const known = error instanceof Prisma.PrismaClientKnownRequestError ? PRISMA_ERRORS[error.code] : undefined;
        throw known ? new ServiceException(known) : error;
    }
}

/** A read since a time returns all of them. */
const RUN_LOG_LINES = 5_000;

const NOT_DEPLOYED = "Deploy this App first. Jobs run its current Deployment.";
const RUNNING = "This cron job is running. Wait for it to finish.";
const NOT_PLACED =
    "No Server of this Compute can run this cron job: none with the Apps role is connected, open to new Replicas, runs tasks and holds the App's current Deployment.";
const SCHEDULED_RUN =
    "The schedule started this run, so Fastploy cannot cancel it. Its time limit stops it, and so does deleting the cron job.";
const STARTING = "This run is still starting. Try again in a moment.";
/** Run now of one Cron job, one at a time in this process. */
const runsNow = new KeyedQueue();
const DAY_MS = 24 * 60 * 60_000;

/** `since` is RFC 3339; each line starts with its time. */
function linesSince(output: string, since?: string) {
    if (!since) return output;
    const from = Date.parse(since);
    return output
        .split("\n")
        .filter((line) => {
            const at = Date.parse(line.slice(0, line.indexOf(" ")));
            return Number.isNaN(at) || at >= from;
        })
        .join("\n");
}

const PRISMA_ERRORS: Record<string, string> = {
    P2002: "This App already has a cron job with this name.",
    P2025: "This cron job no longer exists.",
};

const MOVING = "This cron job is moving to another Server. Try again in a minute.";

type RunInput = {
    command: string;
    timeoutMinutes: number;
    followed?: boolean;
    cronJob?: { id: string; name: string; serverId: string };
};

/**
 * A command and a Run now are tasks that run the App's current Deployment with the run's command. A Cron job's schedule
 * fires on the Server that owns the job, with or without the control plane, and a Run now goes to that Server too.
 */
class AppJobService {
    async getView(appId: string, now = new Date()): Promise<AppJobsView> {
        const [cronJobs, runs] = await Promise.all([
            dataAccess.client.appCronJob.findMany({ where: { appId }, orderBy: { name: "asc" } }),
            appJobRunService.list(appId, { limit: MAX_RUNS_LISTED }),
        ]);
        return {
            cronJobs: cronJobs.map((job) => ({
                ...job,
                nextRunAt: job.enabled ? nextRun(job.schedule, now) : undefined,
            })),
            runs,
        };
    }

    async listRunsOf(appId: string, { job, since, limit }: { job?: string; since?: Date; limit: number }) {
        const cronJob =
            job === undefined
                ? undefined
                : await dataAccess.client.appCronJob.findUnique({
                      where: { appId_name: { appId, name: job } },
                      select: { id: true },
                  });
        if (job !== undefined && !cronJob) throw new ServiceException(`This App has no cron job ${job}.`);
        const from = since ?? new Date(Date.now() - JOB_RUN_RETENTION_DAYS * DAY_MS);
        return appJobRunService.list(appId, { cronJobId: cronJob?.id, since: from, limit });
    }

    async listCronJobs(appId: string, now = new Date()) {
        const [cronJobs, runs] = await Promise.all([
            dataAccess.client.appCronJob.findMany({ where: { appId }, orderBy: { name: "asc" } }),
            this.listRunsOf(appId, { limit: MAX_RUNS_LISTED }),
        ]);
        return cronJobs.map((job) => ({
            ...job,
            nextRunAt: job.enabled ? nextRun(job.schedule, now) : undefined,
            lastRun: runs.find(({ cronJobId }) => cronJobId === job.id),
        }));
    }

    /** A new one is given a Server at once, and its Server's next document carries the change. */
    async save(appId: string, { id, ...data }: CronJobEditModel & { id?: string }, source?: WriteSource) {
        const saved = await this.change(
            appId,
            (tx) =>
                id
                    ? tx.appCronJob.update({ where: { id, appId }, data })
                    : tx.appCronJob.create({ data: { ...data, appId } }),
            source,
        );
        await this.placeJobsOf(appId);
        return saved;
    }

    async setEnabled(appId: string, id: string, enabled: boolean) {
        const saved = await this.change(appId, (tx) =>
            tx.appCronJob.update({ where: { id, appId }, data: { enabled } }),
        );
        await this.placeJobsOf(appId);
        return saved;
    }

    async placeJobsOf(appId: string) {
        await cronJobPlacementService.reconcileForApp(appId);
    }

    /**
     * A Run now is cancelled, and its Server's next document, without the job, stops a scheduled one. Its past runs
     * stay for their seven days.
     */
    async delete(appId: string, id: string, source?: WriteSource) {
        const { running, servers } = await this.change(
            appId,
            async (tx) => {
                const runs = await tx.appJobRun.findMany({
                    where: { appId, cronJobId: id, status: "RUNNING", taskId: { not: null } },
                    select: { taskId: true },
                });
                await tx.appCronJob.delete({ where: { id, appId } });
                return { running: runs, servers: await cronJobPlacementService.release(tx, id) };
            },
            source,
        );
        for (const { taskId } of running) if (taskId) await taskService.cancel(taskId);
        await workloadDesiredService.publish(servers);
    }

    /** fastploy.yaml's `jobs` refuse changes from anywhere but the file's apply. */
    private async change<T>(appId: string, write: (tx: Db) => Promise<T>, source?: WriteSource): Promise<T> {
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, appId, ["cronJobs"], source);
        return withKnownErrors(() =>
            appDeploymentService.withMutableApp(appId, () =>
                dataAccess.client.$transaction(async (tx) => {
                    await jobsApp(tx, appId);
                    return write(tx);
                }),
            ),
        );
    }

    /** A `followed` run ends with the client that follows it (app-job-run.service.ts `stopUnfollowed`). */
    async runCommand(appId: string, command: string, timeoutMinutes = DEFAULT_JOB_TIMEOUT_MINUTES, followed = false) {
        return this.startRun(appId, { command, timeoutMinutes, followed });
    }

    /** Its Server then says how it ended. A run that ended stays as it ended. */
    async cancelRun(appId: string, runId: string) {
        const run = await dataAccess.client.appJobRun.findFirstOrThrow({
            where: { id: runId, appId },
            select: { status: true, trigger: true },
        });
        if (run.status !== "RUNNING") return;
        if (run.trigger === "SCHEDULE") throw new ServiceException(SCHEDULED_RUN);
        if (!(await appJobRunService.stop(runId))) throw new ConflictException(STARTING);
    }

    /** None for another App's run or one older than seven days. */
    async getRun(appId: string, runId: string) {
        return (await appJobRunService.find(appId, runId))?.run;
    }

    /**
     * `since` is RFC 3339 and each line follows its time, so a client can follow by polling: from its Server while it
     * runs, then the end Fastploy kept. Empty until its container starts.
     */
    async getRunLogs(appId: string, runId: string, since?: string) {
        const stored = await appJobRunService.find(appId, runId);
        if (!stored) return undefined;
        const { task, container } = stored;
        const target =
            task && !task.finishedAt && task.startedAt
                ? { taskId: task.id, environmentId: task.environmentId, serverId: task.serverId }
                : container;
        if (!target) return linesSince(stored.output, since);
        return runtimeClient.logText(target, since ? { since } : { tail: RUN_LOG_LINES });
    }

    async runNowByName(appId: string, name: string) {
        const cronJob = await dataAccess.client.appCronJob.findUnique({
            where: { appId_name: { appId, name } },
            select: { id: true },
        });
        if (!cronJob) throw new ServiceException(`This App has no cron job ${name}.`);
        return this.runNow(appId, cronJob.id);
    }

    /** Suspended or not. The job's Server refuses it too while a scheduled run goes on. */
    async runNow(appId: string, cronJobId: string) {
        const cronJob = await dataAccess.client.appCronJob.findFirst({
            where: { id: cronJobId, appId },
        });
        if (!cronJob) throw new ServiceException(PRISMA_ERRORS.P2025);
        return runsNow.run(cronJob.id, async () => {
            const running = await dataAccess.client.appJobRun.count({
                where: { cronJobId: cronJob.id, status: "RUNNING" },
            });
            if (running > 0) throw new ServiceException(RUNNING);
            let owner = await cronJobPlacementService.ownerOf(cronJob.id);
            if (!owner) {
                await this.placeJobsOf(appId);
                owner = await cronJobPlacementService.ownerOf(cronJob.id);
            }
            if (!owner) throw new ServiceException(NOT_PLACED);
            if (owner.movingTo) throw new ServiceException(MOVING);
            return this.startRun(appId, { ...cronJob, cronJob: { ...cronJob, serverId: owner.serverId } });
        });
    }

    /** A run whose task cannot start is not kept, and says why. */
    private async startRun(appId: string, { command, timeoutMinutes, followed, cronJob }: RunInput) {
        const app = await dataAccess.client.app.findUniqueOrThrow({ where: { id: appId }, select: { appType: true } });
        assertRunsJobs(app);
        await appDeploymentService.assertNotHeld(appId);
        const deploymentId = await currentDeploymentOf(appId);
        const runId = randomUUID();
        await dataAccess.client.appJobRun.create({
            data: {
                id: runId,
                appId,
                trigger: "PERSON",
                command,
                status: "RUNNING",
                startedAt: new Date(),
                followedUntil: followed ? followedUntil() : null,
                cronJobId: cronJob?.id ?? null,
                cronJobName: cronJob?.name ?? null,
            },
        });
        try {
            const task = await taskService.start({
                appId,
                deploymentId,
                source: appJobRunService.taskSource(runId),
                command,
                timeoutSeconds: timeoutMinutes * 60,
                cronJob: cronJob && { id: cronJob.id, serverId: cronJob.serverId },
            });
            await dataAccess.client.appJobRun.updateMany({ where: { id: runId }, data: { taskId: task.id } });
        } catch (error) {
            await dataAccess.client.appJobRun.deleteMany({ where: { id: runId } });
            throw error;
        }
        liveChanges.publish({ topic: "run", id: runId, appId });
        return runId;
    }
}

function assertRunsJobs(app: { appType: string }) {
    if (app.appType !== "APP") throw new ServiceException("Databases do not run jobs. Run them from an App.");
}

function nextRun(schedule: string, now: Date) {
    return CronExpressionParser.parse(schedule, { currentDate: now, tz: "Etc/UTC" }).next().toDate();
}

/** The one its latest accepted rollout runs. */
async function currentDeploymentOf(appId: string) {
    const rollout = await dataAccess.client.rollout.findFirst({
        where: { appId, acceptedAt: { not: null } },
        orderBy: { acceptedAt: "desc" },
        select: { deploymentId: true },
    });
    if (!rollout) throw new ServiceException(NOT_DEPLOYED);
    return rollout.deploymentId;
}

const appJobService = new AppJobService();
export default appJobService;

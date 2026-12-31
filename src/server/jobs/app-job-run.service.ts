import type { Prisma, Task } from "@prisma/client";
import type { AgentCronRun } from "@/shared/agent-protocol/v1/runtime";
import { dateFormat } from "@/shared/format/date";
import {
    type AppJobRun,
    type AppJobRunFailureReason,
    type AppJobRunStatus,
    type AppJobRunTrigger,
    FOLLOWED_RUN_SILENCE_MS,
    JOB_RUN_RETENTION_DAYS,
} from "@/shared/model/app-job.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import dataAccess from "../adapters/db.client";
import alertService, { type AlertInput } from "../alerts/alert.service";
import { ContainerCidrUtils } from "../compute/container-cidr.utils";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import netConfigService from "../runtime/net-config.service";
import taskService, { cancelWork } from "../runtime/task.service";
import { liveChanges } from "../utils/live-changes.utils";
import { eachApart, runSteps } from "../utils/pass.utils";
import { LOST_RUN, unsuccessfulEnd } from "./job-run-failure.utils";

const DAY_MS = 24 * 60 * 60_000;
/** A run's limit is a day, so one still RUNNING this long was lost with its Server. */
const LOST_AFTER_MS = 25 * 60 * 60_000;
/** A job no Server took for this long, while its App runs a Deployment, has an Alert. */
const UNPLACED_AFTER_MS = 2 * 60_000;
const RUN_SOURCE = "run-";
const { formatDateTime } = dateFormat("UTC");

type StoredRun = {
    id: string;
    cronJobId: string | null;
    cronJobName: string | null;
    trigger: string;
    command: string;
    status: string;
    exitCode: number | null;
    failureReason: string | null;
    failure: string | null;
    dueAt: Date | null;
    startedAt: Date;
    finishedAt: Date | null;
    cancelRequestedAt: Date | null;
};

function fromStoredRun(run: StoredRun): AppJobRun {
    return {
        id: run.id,
        cronJobId: run.cronJobId ?? undefined,
        job: run.cronJobName ?? undefined,
        trigger: run.trigger as AppJobRunTrigger,
        command: run.command,
        status: run.status as AppJobRunStatus,
        dueAt: run.dueAt ?? undefined,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt ?? undefined,
        cancelRequestedAt: run.cancelRequestedAt ?? undefined,
        exitCode: run.exitCode ?? undefined,
        failureReason: (run.failureReason as AppJobRunFailureReason | null) ?? undefined,
        failure: run.failure ?? undefined,
    };
}

export const followedUntil = (now = Date.now()) => new Date(now + FOLLOWED_RUN_SILENCE_MS);

/** `network` says the run's address joined or left the Compute's Traffic rules. */
type RecordedRun = {
    id: string;
    appId: string;
    environmentId: string;
    ended: boolean;
    output: boolean;
    network: boolean;
};

function cronRunEnd(run: AgentCronRun, cancelRequestedAt: Date | null) {
    if (run.state === "SKIPPED") return { status: "SKIPPED", failureReason: null, failure: run.error };
    if (run.state === "SUCCEEDED") return { status: "SUCCEEDED", failureReason: null, failure: null };
    if (run.state === "RUNNING") return { status: "RUNNING", failureReason: null, failure: null };
    return unsuccessfulEnd({ ...run, cancelRequestedAt, cancelled: run.cancelled ?? cancelRequestedAt !== null });
}

/**
 * Kept for seven days with the end of their output. A scheduled run is recorded from the heartbeats that carry it, once
 * however often it is sent. A Cron job whose latest run failed, or that no Server can fire, has an Alert until that
 * changes, or the job is suspended or deleted.
 */
class AppJobRunService {
    async sweep(now = new Date()) {
        const before = new Date(now.getTime() - JOB_RUN_RETENTION_DAYS * DAY_MS);
        await runSteps({
            "[Runs] Runs nobody follows were not stopped.": () => this.stopUnfollowed(now),
            "[Runs] Old runs were not deleted.": async () => {
                await dataAccess.client.appJobRun.deleteMany({ where: { startedAt: { lt: before } } });
                await taskService.prune(before);
            },
            "[Runs] Lost runs were not ended.": () => this.endLost(now),
            "[Runs] Missed output was not read.": () => this.readMissedOutput(now),
            "[Runs] Failed Cron jobs were not checked.": () => this.checkFailures(now),
        });
    }

    /** Only a run started to be followed. */
    async follow(appId: string, runId: string) {
        await dataAccess.client.appJobRun.updateMany({
            where: { id: runId, appId, status: "RUNNING", followedUntil: { not: null } },
            data: { followedUntil: followedUntil() },
        });
    }

    /** Their client lost its connection or was killed, and no one is left to stop them. */
    private async stopUnfollowed(now: Date) {
        const left = await dataAccess.client.appJobRun.findMany({
            where: { status: "RUNNING", followedUntil: { lt: now } },
            select: { id: true },
        });
        await eachApart(
            left,
            1,
            ({ id }) => `[Runs] Run ${id} was not cancelled.`,
            ({ id }) => this.cancel(id),
        );
    }

    /**
     * Its Server then says how it ended. A run that ended stays as it ended, and one whose task is not made yet is
     * cancelled once it is (app-job.service.ts `startRun`).
     */
    async cancel(runId: string) {
        await dataAccess.client.appJobRun.updateMany({
            where: { id: runId, status: "RUNNING", cancelRequestedAt: null },
            data: { cancelRequestedAt: new Date() },
        });
        const run = await dataAccess.client.appJobRun.findUnique({
            where: { id: runId },
            select: { appId: true, status: true, serverId: true },
        });
        if (run?.status !== "RUNNING") return;
        const task = await taskService.find(this.taskSource(runId));
        if (task) await taskService.cancel(task.id);
        if (run.serverId) signalNodeWork(run.serverId);
        liveChanges.publish({ topic: "run", id: runId, appId: run.appId });
    }

    /** The scheduled runs a Server has to stop: its Agent runs each as a task named by the run. */
    async cancelsFor(serverId: string, now: Date) {
        const runs = await dataAccess.client.appJobRun.findMany({
            where: { serverId, trigger: "SCHEDULE", status: "RUNNING", cancelRequestedAt: { not: null } },
            select: { id: true, cancelRequestedAt: true },
        });
        return runs.map(({ id, cancelRequestedAt }) => cancelWork(id, cancelRequestedAt ?? now));
    }

    /**
     * A Server back from an outage reports its runs in a heartbeat before its session opens. Each is read once its
     * Server reconnects, while the Server still keeps it (a day); a lost run has none.
     */
    private async readMissedOutput(now: Date) {
        const missed = await dataAccess.client.appJobRun.findMany({
            where: {
                trigger: "SCHEDULE",
                taskId: null,
                status: { in: ["SUCCEEDED", "FAILED", "CANCELLED"] },
                output: null,
                finishedAt: { gte: new Date(now.getTime() - DAY_MS) },
                server: { agentSessions: { some: { closedAt: null } } },
                OR: [{ failure: null }, { failure: { not: LOST_RUN.message } }],
            },
            select: { id: true, appId: true, serverId: true, app: { select: { environmentId: true } } },
        });
        await eachApart(
            missed,
            1,
            ({ id }) => `[Runs] The output of run ${id} was not read.`,
            async (run) => {
                const read = await taskService.outputOf(
                    { taskId: run.id, environmentId: run.app.environmentId, serverId: run.serverId ?? "" },
                    null,
                );
                if (read.output === null) return;
                await dataAccess.client.appJobRun.updateMany({ where: { id: run.id, output: null }, data: read });
                liveChanges.publish({ topic: "run", id: run.id, appId: run.appId });
            },
        );
    }

    /**
     * Their Server was removed, or they started longer ago than a run may last. A report that comes after all still
     * says how they ended.
     */
    private async endLost(now: Date) {
        const lost = await dataAccess.client.appJobRun.findMany({
            where: {
                trigger: "SCHEDULE",
                status: "RUNNING",
                taskId: null,
                OR: [{ serverId: null }, { startedAt: { lt: new Date(now.getTime() - LOST_AFTER_MS) } }],
            },
            select: {
                id: true,
                appId: true,
                cancelRequestedAt: true,
                address: true,
                app: { select: { environment: { select: { computeId: true } } } },
            },
        });
        const addressed = new Set<string>();
        for (const { id, appId, cancelRequestedAt, address, app } of lost) {
            await dataAccess.client.appJobRun.updateMany({
                where: { id, status: "RUNNING" },
                data: cancelRequestedAt
                    ? { status: "CANCELLED", address: null, finishedAt: now }
                    : {
                          status: "FAILED",
                          address: null,
                          failureReason: LOST_RUN.reason,
                          failure: LOST_RUN.message,
                          finishedAt: now,
                      },
            });
            if (address) addressed.add(app.environment.computeId);
            liveChanges.publish({ topic: "run", id, appId });
        }
        for (const computeId of addressed) await netConfigService.publish(computeId);
    }

    /**
     * In the heartbeat's transaction, so the Agent forgets only what is kept; by ID, so a run sent twice is one. A run
     * never goes back from ended to running. One due time is one record: a skipped record gives way to a run of the
     * same due time, such as one the job's new Server fired after a move. A Server reports runs of its own Compute's
     * Apps, and ends only the ones it started.
     */
    async recordCronRuns(tx: Prisma.TransactionClient, serverId: string, runs: AgentCronRun[]): Promise<RecordedRun[]> {
        if (runs.length === 0) return [];
        const { computeId, containerSubnet } = await tx.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { computeId: true, containerSubnet: true },
        });
        const ofCompute = { environment: { computeId } };
        const [apps, jobs] = await Promise.all([
            tx.app.findMany({
                where: { id: { in: runs.map(({ app }) => app) }, ...ofCompute },
                select: { id: true, environmentId: true },
            }),
            tx.appCronJob.findMany({
                where: { id: { in: runs.map(({ job }) => job) }, app: ofCompute },
                select: { id: true, name: true, appId: true },
            }),
        ]);
        const appsById = new Map(apps.map((app) => [app.id, app]));
        const jobsById = new Map(jobs.map((job) => [job.id, job]));
        const recorded: RecordedRun[] = [];
        for (const run of runs) {
            const app = appsById.get(run.app);
            if (!app) continue;
            const job = jobsById.get(run.job);
            const cronJobId = job?.appId === app.id ? job.id : null;
            const address =
                run.state === "RUNNING" ? ContainerCidrUtils.ownAddress(containerSubnet, run.address ?? null) : null;
            const stored = await this.recordCronRun(tx, serverId, { ...run, address }, cronJobId, job?.name ?? null);
            if (!stored) continue;
            const ended = run.state !== "RUNNING";
            recorded.push({
                id: run.id,
                appId: app.id,
                environmentId: app.environmentId,
                ended,
                output: ended && run.state !== "SKIPPED" && !run.lost,
                network: stored.address !== address,
            });
        }
        return recorded;
    }

    private async recordCronRun(
        tx: Prisma.TransactionClient,
        serverId: string,
        run: AgentCronRun,
        cronJobId: string | null,
        cronJobName: string | null,
    ): Promise<{ address: string | null } | undefined> {
        const stored = await tx.appJobRun.findUnique({
            where: { id: run.id },
            select: { status: true, serverId: true, appId: true, cancelRequestedAt: true, address: true },
        });
        if (stored && (stored.serverId !== serverId || stored.appId !== run.app)) return undefined;
        if (stored && stored.status !== "RUNNING" && run.state === "RUNNING") return undefined;
        const dueAt = new Date(run.dueAt);
        if (cronJobId && run.state === "SKIPPED") {
            // A run of the due time, or another Server's skipped record of it (both skip it across a move), is kept.
            const recorded = await tx.appJobRun.count({ where: { cronJobId, dueAt, id: { not: run.id } } });
            if (recorded > 0) return undefined;
        } else if (cronJobId) {
            await tx.appJobRun.deleteMany({ where: { cronJobId, dueAt, status: "SKIPPED", id: { not: run.id } } });
        }
        const columns = {
            ...cronRunEnd(run, stored?.cancelRequestedAt ?? null),
            address: run.address ?? null,
            exitCode: run.exitCode,
            finishedAt: run.finishedAt ? new Date(run.finishedAt) : null,
        };
        await tx.appJobRun.upsert({
            where: { id: run.id },
            create: {
                id: run.id,
                appId: run.app,
                serverId,
                cronJobId,
                cronJobName,
                trigger: "SCHEDULE",
                command: run.command,
                dueAt,
                startedAt: run.startedAt ? new Date(run.startedAt) : dueAt,
                ...columns,
            },
            update: columns,
        });
        return { address: stored?.address ?? null };
    }

    /** The Server keeps a run's output a day. */
    async afterCronRuns(serverId: string, runs: RecordedRun[]) {
        for (const run of runs) liveChanges.publish({ topic: "run", id: run.id, appId: run.appId });
        for (const run of runs.filter(({ output }) => output)) {
            const output = await taskService.outputOf(
                { taskId: run.id, environmentId: run.environmentId, serverId },
                null,
            );
            if (output.output !== null)
                await dataAccess.client.appJobRun.updateMany({ where: { id: run.id }, data: output });
        }
    }

    taskSource(runId: string) {
        return `${RUN_SOURCE}${runId}`;
    }

    /** The history limit applies to the list, never to another Cron job's last run. */
    async latest(appId: string, since: Date) {
        const rows = await dataAccess.client.$queryRaw<StoredRun[]>`
            SELECT latest.* FROM "AppCronJob" job
            CROSS JOIN LATERAL (
                SELECT id, "cronJobId", "cronJobName", trigger, command, status, "exitCode",
                    "failureReason", failure, "dueAt", "startedAt", "finishedAt", "cancelRequestedAt"
                FROM "AppJobRun"
                WHERE "cronJobId" = job.id AND "appId" = job."appId" AND "startedAt" >= ${since}
                ORDER BY "startedAt" DESC, id DESC LIMIT 1
            ) latest WHERE job."appId" = ${appId}
        `;
        return rows.map(fromStoredRun);
    }

    async list(appId: string, { cronJobId, since, limit }: { cronJobId?: string; since?: Date; limit: number }) {
        const runs = await dataAccess.client.appJobRun.findMany({
            where: { appId, cronJobId, startedAt: since ? { gte: since } : undefined },
            orderBy: { startedAt: "desc" },
            take: limit,
        });
        return runs.map(fromStoredRun);
    }

    async find(appId: string, runId: string) {
        const run = await dataAccess.client.appJobRun.findFirst({
            where: { id: runId, appId },
            include: { task: true, app: { select: { environmentId: true } } },
        });
        return run
            ? {
                  run: fromStoredRun(run),
                  output: run.output ?? "",
                  outputTruncated: run.outputTruncated,
                  task: run.task,
                  container:
                      run.serverId && run.status === "RUNNING"
                          ? { taskId: run.id, environmentId: run.app.environmentId, serverId: run.serverId }
                          : undefined,
              }
            : undefined;
    }

    /** A task that is not a run's changes nothing. */
    async recordEnd(task: Task, resultOutput: string | null) {
        if (!task.source.startsWith(RUN_SOURCE)) return;
        const runId = task.source.slice(RUN_SOURCE.length);
        const end =
            task.state === "SUCCEEDED"
                ? { status: "SUCCEEDED", failureReason: null, failure: null }
                : unsuccessfulEnd(task);
        // One cancelled before its container started has no log on its Server, which may be away.
        const output =
            task.cancelled && !task.startedAt ? { output: "" } : await taskService.output(task, resultOutput);
        const { count } = await dataAccess.client.appJobRun.updateMany({
            where: { id: runId },
            data: {
                taskId: task.id,
                ...end,
                exitCode: task.exitCode,
                finishedAt: task.finishedAt ?? new Date(),
                ...output,
            },
        });
        const run = count > 0 ? await dataAccess.client.appJobRun.findUnique({ where: { id: runId } }) : null;
        if (run) liveChanges.publish({ topic: "run", id: run.id, appId: run.appId });
    }

    /** Only on the Computes just read. */
    private async checkFailures(now: Date) {
        const jobs = await dataAccess.client.appCronJob.findMany({
            where: { enabled: true, app: { deletionStatus: null } },
            select: {
                id: true,
                name: true,
                appId: true,
                createdAt: true,
                app: {
                    select: {
                        name: true,
                        projectId: true,
                        environmentId: true,
                        desiredState: true,
                        project: { select: { name: true, organizationId: true } },
                        environment: { select: { name: true, computeId: true } },
                        _count: { select: { rollouts: { where: { acceptedAt: { not: null } } } } },
                    },
                },
                runs: {
                    where: { status: { in: ["SUCCEEDED", "FAILED"] } },
                    orderBy: { finishedAt: { sort: "desc", nulls: "last" } },
                    take: 1,
                    select: { id: true, status: true, failure: true, finishedAt: true },
                },
            },
        });
        const owned = new Set(
            (
                await dataAccess.client.workloadOwnership.findMany({
                    where: { workload: { in: jobs.map(({ id }) => `cron:${id}`) } },
                    select: { workload: true },
                })
            ).map(({ workload }) => workload.slice("cron:".length)),
        );
        const problems = jobs.flatMap((job): AlertInput[] => {
            const [latest] = job.runs;
            const { app } = job;
            const unplaced =
                !owned.has(job.id) &&
                app.desiredState !== "STOPPED" &&
                app._count.rollouts > 0 &&
                now.getTime() - job.createdAt.getTime() > UNPLACED_AFTER_MS;
            if (latest?.status !== "FAILED" && !unplaced) return [];
            return [
                {
                    organizationId: app.project.organizationId,
                    kind: "CRON_JOB_FAILED",
                    subjectId: job.id,
                    subjectName: `${job.name} of ${app.name} (${app.project.name} · ${app.environment.name})`,
                    path: appPath({ ...app, appId: job.appId, tab: "settings", section: "cron-jobs" }),
                    detail:
                        latest?.status === "FAILED"
                            ? failedDetail(job.name, app.name, latest)
                            : `No Server of the Compute can run ${job.name}: none with the Apps role is connected, open to new Replicas, runs tasks and holds the App's current Deployment. Its runs are not happening.`,
                    appId: job.appId,
                    computeId: app.environment.computeId,
                },
            ];
        });
        await alertService.reconcile("CRON_JOB_FAILED", problems);
    }
}

/** Names the job, as fastploy doctor shows the detail under the service alone. */
function failedDetail(
    job: string,
    service: string,
    run: { id: string; failure: string | null; finishedAt: Date | null },
) {
    const when = run.finishedAt ? ` at ${formatDateTime(run.finishedAt)}` : "";
    const why = run.failure ? ` because ${run.failure}` : ".";
    return `The latest run of ${job} ended${when} and failed${why} Its output is under Cron jobs in the App's Settings, and in fastploy logs ${service} --run ${run.id}.`;
}

const appJobRunService = new AppJobRunService();
export default appJobRunService;

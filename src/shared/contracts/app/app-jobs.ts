import * as z from "zod";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import {
    APP_JOB_RUN_FAILURE_REASONS,
    APP_JOB_RUN_STATUSES,
    APP_JOB_RUN_TRIGGERS,
    cronJobEditZodModel,
    RUN_OUTPUT_STATES,
    runCommandZodModel,
} from "@/shared/model/app-job.model";
import { appParams, readApp, writeApp } from "../app-resource";

/** Unique in its App; the `job` resolver loads it through the App. */
const jobParams = z.object({ appId: z.string(), name: z.string().min(1) });
const runParams = z.object({ appId: z.string(), runId: z.uuid() });
const writeCronJob = { kind: "resource", resource: "cronJob", param: "name", level: "write" } as const;

const jobsChanged = ({ params }: { params?: Record<string, string> }) => [["app", "apps", params?.appId, "cron-jobs"]];

const cronJob = z.object({
    id: z.string(),
    appId: z.string(),
    name: z.string(),
    schedule: z.string(),
    command: z.string(),
    enabled: z.boolean(),
    timeoutMinutes: z.number().int(),
    createdAt: z.date(),
    updatedAt: z.date(),
    nextRunAt: z.date().optional(),
});

const jobRun = z.object({
    id: z.string(),
    cronJobId: z.string().optional(),
    job: z.string().optional(),
    trigger: z.enum(APP_JOB_RUN_TRIGGERS),
    command: z.string(),
    status: z.enum(APP_JOB_RUN_STATUSES),
    dueAt: z.date().optional(),
    startedAt: z.date(),
    finishedAt: z.date().optional(),
    cancelRequestedAt: z.date().optional(),
    exitCode: z.number().int().optional(),
    failureReason: z.enum(APP_JOB_RUN_FAILURE_REASONS).optional(),
    failure: z.string().optional(),
});

/** Says why the Compute did not apply it, if it did not. */
const savedJob = z.object({ message: z.string() });

const onJob = (action: string, summary: (name: string) => string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "cronJob", id: input.params?.name ?? "" }),
    summary: (input) => summary(input.params?.name ?? ""),
});

export const appJobsContracts = {
    getAppCronJobs: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/cron-jobs",
        summary: "An App's Cron jobs and its runs of the last seven days, newest first",
        params: appParams,
        response: z.object({
            cronJobs: z.array(cronJob),
            runs: z.array(jobRun),
        }),
        access: readApp,
    }),
    saveCronJob: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/cron-jobs",
        summary: "Create a Cron job, or change the one id names",
        params: appParams,
        body: cronJobEditZodModel.extend({ id: z.uuid().optional() }),
        response: savedJob,
        access: writeApp,
        invalidates: jobsChanged,
    }),
    setCronJobEnabled: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/cron-jobs/:name/enabled",
        summary: "Suspend or resume a Cron job's schedule",
        params: jobParams,
        body: z.object({ enabled: z.boolean() }),
        response: savedJob,
        access: writeCronJob,
        invalidates: jobsChanged,
    }),
    deleteCronJob: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId/cron-jobs/:name",
        summary: "Delete a Cron job and its run history; a run in progress stops",
        params: jobParams,
        response: z.undefined(),
        access: writeCronJob,
        destructive: true,
        activity: onJob("cronJob.delete", (name) => `Deleted the Cron job ${name}`),
        invalidates: jobsChanged,
    }),
    runCronJobNow: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/cron-jobs/:name/run",
        summary: "Run a Cron job now; answers its run's ID",
        params: jobParams,
        response: z.object({ runId: z.string() }),
        access: writeCronJob,
        invalidates: jobsChanged,
    }),
    runCommand: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/commands",
        summary: "Run a command once in a new container of the App's current Deployment; answers its run's ID",
        params: appParams,
        body: runCommandZodModel,
        response: z.object({ runId: z.string() }),
        access: writeApp,
        activity: {
            action: "app.command.run",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: () => "Ran a command",
        },
        invalidates: jobsChanged,
    }),
    cancelRun: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/runs/:runId/cancel",
        summary: "Cancel a run of a Cron job or a command; it ends once its Server stopped it",
        params: runParams,
        response: z.undefined(),
        access: { kind: "resource", resource: "run", param: "runId", level: "write" },
        destructive: true,
        activity: {
            action: "run.cancel",
            target: (input) => ({ type: "run", id: input.params?.runId ?? "" }),
            summary: () => "Cancelled a run",
        },
        invalidates: jobsChanged,
    }),
    getRunOutput: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/runs/:runId/output",
        summary:
            "A run's output, or its lines from since on: while it runs, from its Server; then the end of it Fastploy kept, each line after its time",
        params: runParams,
        query: z.object({ since: z.string().datetime({ offset: true }).optional() }),
        response: z.object({ output: z.string(), state: z.enum(RUN_OUTPUT_STATES), serverOffline: z.boolean() }),
        access: { kind: "resource", resource: "run", param: "runId", level: "read" },
    }),
};

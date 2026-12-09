import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { APP_JOB_RUN_FAILURE_REASONS, APP_JOB_RUN_STATUSES } from "@/shared/model/app-job.model";

const cronJobResponse = z.object({
    name: z.string(),
    schedule: z.string().describe("Five cron fields, in UTC"),
    command: z.string(),
    enabled: z.boolean(),
    timeoutMinutes: z.number().int(),
    nextRunAt: z.date().nullable().describe("null while it is suspended"),
    lastRun: z
        .object({
            id: z.string(),
            status: z.enum(APP_JOB_RUN_STATUSES),
            exitCode: z.number().int().nullable(),
            startedAt: z.date(),
            finishedAt: z.date().nullable(),
            failureReason: z.enum(APP_JOB_RUN_FAILURE_REASONS).nullable(),
            failure: z.string().nullable(),
        })
        .nullable()
        .describe("Its latest run of the last 7 days, scheduled or started by a person"),
});

export const jobContracts = {
    listCronJobs: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/cron-jobs",
        summary: "List an app's cron jobs with their schedule, next run and latest run",
        params: z.object({ appId: z.string() }),
        response: z.array(cronJobResponse),
        access: { kind: "resource", resource: "app", param: "appId", level: "read" },
    }),
    runCronJob: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/cron-jobs/:name/runs",
        summary:
            "Run a cron job now, suspended or not, exactly as its schedule runs it: the same image, variables, files, time limit and working directory. Refused while a run of it is going; returns the run's ID",
        params: z.object({ appId: z.string(), name: z.string().min(1) }),
        response: z.object({ id: z.string() }),
        // Like running a command: a deploy key may, as it can already ship code that reads the App's secrets.
        access: { kind: "resource", resource: "cronJob", param: "name", level: "deploy" },
    }),
};

import * as z from "zod";
import { defineContract, POLLED_RATE_LIMIT } from "@/shared/api/contract";
import {
    APP_JOB_RUN_FAILURE_REASONS,
    APP_JOB_RUN_STATUSES,
    APP_JOB_RUN_TRIGGERS,
    MAX_RUNS_LISTED,
    runCommandZodModel,
} from "@/shared/model/app-job.model";

/** The resolver loads it through the App the path names, at the App's level. */
const runParams = z.object({ appId: z.string(), runId: z.uuid() });

const runResponse = z.object({
    id: z.string(),
    job: z.string().nullable().describe("The cron job's name; null for a one-off command"),
    trigger: z.enum(APP_JOB_RUN_TRIGGERS).describe("SCHEDULE when its schedule started it, PERSON otherwise"),
    command: z.string(),
    status: z.enum(APP_JOB_RUN_STATUSES),
    exitCode: z.number().int().nullable(),
    dueAt: z.date().optional().describe("The schedule's time for the run, when its schedule started it"),
    startedAt: z.date(),
    finishedAt: z.date().optional(),
    cancelRequestedAt: z
        .date()
        .optional()
        .describe("When someone asked to cancel it; it stays RUNNING until its Server says how it ended"),
    failureReason: z.enum(APP_JOB_RUN_FAILURE_REASONS).optional(),
    failure: z.string().optional().describe('Why it failed, as the end of "failed because …"'),
});

const runListQuery = z.object({
    job: z.string().min(1).optional().describe("Only runs of the cron job with this name"),
    since: z.string().datetime({ offset: true }).optional().describe("Only runs that started then or later (RFC 3339)"),
    limit: z.coerce.number().int().min(1).max(MAX_RUNS_LISTED).default(50),
});

const readApp = { kind: "resource", resource: "app", param: "appId", level: "read" } as const;

export const runContracts = {
    listRuns: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/runs",
        summary:
            "List an app's runs of cron jobs and commands, newest first, both scheduled and started by a person; Fastploy keeps them 7 days",
        params: z.object({ appId: z.string() }),
        query: runListQuery,
        response: z.array(runResponse),
        access: readApp,
    }),
    runCommand: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/runs",
        summary:
            "Run a command once with sh -c in a new container of the app's current Deployment, with its variables, secrets and files; returns the run's ID",
        params: z.object({ appId: z.string() }),
        body: runCommandZodModel.extend({
            followed: z
                .boolean()
                .default(false)
                .describe("Cancel it once its follow route was not called for 5 minutes, so it ends with its client"),
        }),
        response: z.object({ id: z.string() }),
        // A deploy key may run commands: it can already ship code that reads the App's secrets.
        access: { kind: "resource", resource: "app", param: "appId", level: "deploy" },
    }),
    followRun: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/runs/:runId/follow",
        summary: "Keep a run started with followed going: it is cancelled 5 minutes after the last call",
        params: runParams,
        response: z.undefined(),
        access: { kind: "resource", resource: "run", param: "runId", level: "deploy" },
    }),
    cancelRun: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/runs/:runId/cancel",
        summary:
            "Cancel a run of a command or cron job, however it started: its Server sends the stop signal, then kills what is left after the app's grace period. The run then ends CANCELLED; one that ended already stays as it ended",
        params: runParams,
        response: z.undefined(),
        access: { kind: "resource", resource: "run", param: "runId", level: "deploy" },
        destructive: true,
        activity: {
            action: "run.cancel",
            target: ({ params }) => ({ type: "run", id: params?.runId ?? "" }),
            summary: () => "Cancelled a run",
        },
    }),
    getRun: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/runs/:runId",
        summary:
            "Get a run of an app's command or cron job; exitCode is the command's, null until it ends. Kept 7 days",
        params: runParams,
        response: runResponse,
        access: { kind: "resource", resource: "run", param: "runId", level: "read" },
        rateLimit: POLLED_RATE_LIMIT,
    }),
    getRunLogs: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/runs/:runId/logs",
        summary:
            "Get a run's output, each line after its time; with since (RFC 3339), only lines from then on. Empty until it starts; once it ended, its last 512 KB, kept 7 days",
        params: runParams,
        query: z.object({ since: z.string().datetime({ offset: true }).optional() }),
        response: z.object({ logs: z.string() }),
        access: { kind: "resource", resource: "run", param: "runId", level: "read" },
    }),
};

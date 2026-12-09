import * as z from "zod";
import { defineContract, POLLED_RATE_LIMIT } from "@/shared/api/contract";
import { AppExtendedWriteZodModel, AppExtendedZodModel } from "@/shared/model/app-extended.model";
import { appMetricsResponseZodModel } from "@/shared/model/app-metrics-api.model";
import { appLogsResponseZodModel } from "@/shared/model/app-tail-log-entry";
import { METRIC_RANGE_KEYS, type MetricRange } from "@/shared/model/metrics.model";

/** A JSON object of Replica IDs and RFC 3339 times, as one query parameter. */
const replicaTimes = z
    .string()
    .transform((value, context) => {
        try {
            return JSON.parse(value) as unknown;
        } catch {
            context.addIssue({ code: "custom", message: "after takes a JSON object of Replica IDs and times." });
            return z.NEVER;
        }
    })
    .pipe(z.record(z.string(), z.string().datetime({ offset: true })));

const appParams = z.object({ appId: z.string() });
const readApp = { kind: "resource", resource: "app", param: "appId", level: "read" } as const;

export const appContracts = {
    listApps: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps",
        summary: "List apps",
        query: z.object({ projectId: z.string().optional() }),
        response: z.array(AppExtendedZodModel),
        access: { kind: "signedIn" },
    }),
    getApp: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId",
        summary: "Get app",
        params: appParams,
        response: AppExtendedZodModel,
        access: readApp,
    }),
    getAppLogs: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/logs",
        summary: "Get current app logs",
        params: appParams,
        query: z.object({
            lines: z.coerce.number().int().positive().max(5000).optional().default(200),
            since: z.string().datetime({ offset: true }).optional(),
            /**
             * The reply holds every line since each named Replica's time, without the `lines` limit; a Replica not
             * named reads from `since` or the start.
             */
            after: replicaTimes.optional(),
        }),
        response: appLogsResponseZodModel,
        access: readApp,
        rateLimit: POLLED_RATE_LIMIT,
    }),
    getAppMetrics: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/metrics",
        summary:
            "An app's usage over a range (live is the last 15 minutes): the points the dashboard charts, a summary, findings, its Deployments, and with deploymentId the hour before and after that Deployment",
        params: appParams,
        query: z.object({
            range: z.enum(METRIC_RANGE_KEYS as [MetricRange, ...MetricRange[]]).default("1h"),
            deploymentId: z.string().optional(),
        }),
        response: appMetricsResponseZodModel,
        access: readApp,
    }),
    saveApp: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps",
        summary: "Create or update app",
        body: AppExtendedWriteZodModel,
        response: AppExtendedZodModel,
        access: {
            kind: "inHandler",
            reason: "Upsert: creating needs createApps in the body's Project, updating needs write access to the App the body names, and a privileged security context needs an Organization admin.",
        },
    }),
    deleteApp: defineContract({
        surface: "v1",
        method: "DELETE",
        path: "/apps/:appId",
        summary:
            "Delete app; withoutLastBackup=true skips the last Backup its schedules take first, such as after it failed",
        params: appParams,
        query: z.object({
            withoutLastBackup: z
                .enum(["true", "false"])
                .default("false")
                .transform((value) => value === "true"),
        }),
        response: z.undefined(),
        access: { kind: "resource", resource: "app", param: "appId", level: "delete" },
    }),
};

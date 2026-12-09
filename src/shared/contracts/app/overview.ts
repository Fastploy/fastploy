import type { AlertKind } from "@prisma/client";
import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { alertKindLabels } from "@/shared/model/alert.model";

const alertKind = z.enum(Object.keys(alertKindLabels) as [AlertKind, ...AlertKind[]]);

const usage = z.object({
    cpuPercent: z.number().optional(),
    ramPercent: z.number().optional(),
    diskPercent: z.number().optional(),
});

export const overviewAppSchema = z.object({
    id: z.string(),
    name: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
});

export const overviewDeploymentSchema = z.object({
    id: z.string(),
    appId: z.string(),
    appName: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    status: z.string(),
    source: z.string().nullable(),
    /** The commit's first line, or the image it ran. */
    title: z.string().nullable(),
    errorMessage: z.string().nullable(),
    createdAt: z.string(),
});

export const overviewAlertSchema = z.object({
    id: z.string(),
    kind: alertKind,
    subjectName: z.string(),
    detail: z.string(),
    path: z.string(),
    appId: z.string().nullable(),
});

export const overviewComputeSchema = z.object({
    id: z.string(),
    name: z.string(),
    status: z.string(),
    publicIpv4: z.string().nullable(),
    serverCount: z.number().optional(),
    projectCount: z.number(),
    environmentCount: z.number(),
    appCount: z.number(),
    usage: usage.optional(),
    /** Such as "survives losing 1 Server", while its Servers answer. */
    resilience: z.string().optional(),
    /** So one busy Server shows even when the Compute as a whole is quiet. */
    servers: z.array(usage.extend({ name: z.string() })).optional(),
});

export const overviewAppUsageSchema = z.object({
    appId: z.string(),
    appName: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    cpuUsagePercent: z.number(),
    ramUsageBytes: z.number(),
});

export const overviewDataSchema = z.object({
    isAdmin: z.boolean(),
    projects: z.array(z.object({ id: z.string(), name: z.string(), apps: z.array(overviewAppSchema) })),
    deployments: z.array(overviewDeploymentSchema),
    alerts: z.array(overviewAlertSchema),
    /** They leave Needs attention but are not fixed yet. */
    readOpenAlerts: z.number(),
    computes: z.array(overviewComputeSchema),
    busiestApps: z.array(overviewAppUsageSchema).optional(),
});

/** One read, filtered to what the person may read. */
export const overviewContracts = {
    getOverview: defineContract({
        surface: "app",
        method: "GET",
        path: "/overview",
        summary:
            "The Overview of the active Organization: the Projects and Apps the person may read, recent Deployments, the open Alerts they see, and for owners and admins Compute",
        response: z.object({
            data: overviewDataSchema,
            computeOptions: z.array(z.object({ id: z.string(), name: z.string() })),
        }),
        access: { kind: "signedIn" },
    }),
};

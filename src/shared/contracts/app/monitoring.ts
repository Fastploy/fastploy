import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { METRIC_RANGE_KEYS, type MetricRange, metricMarkerZodModel } from "@/shared/model/metrics.model";
import { serverResourceZodModel } from "@/shared/model/server-resource.model";

/** Every ready one when none is named. */
const computeQuery = z.object({ computeId: z.string().min(1).optional() });
/** One Server's figures when `serverName` names it, otherwise the Servers in view summed. */
const serversQuery = computeQuery.extend({ serverName: z.string().min(1).max(253).optional() });

const serverUsage = serverResourceZodModel.extend({ computeId: z.string(), computeName: z.string() });

const appUsage = z.object({
    computeId: z.string(),
    computeName: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    appName: z.string(),
    appId: z.string(),
    /** False while the live sample has no figures for the App, as for one just started; its usage reads 0 then. */
    measured: z.boolean(),
    cpuUsage: z.number(),
    cpuUsagePercent: z.number(),
    ramUsageBytes: z.number(),
    currentReplicas: z.number(),
    replicas: z.number(),
    autoscalingEnabled: z.boolean(),
    autoscalingMinReplicas: z.number(),
    autoscalingMaxReplicas: z.number(),
});

const volumeUsage = z.object({
    computeId: z.string(),
    computeName: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    appName: z.string(),
    appId: z.string(),
    volumeId: z.string(),
    mountPath: z.string(),
    usedBytes: z.number(),
    capacityBytes: z.number(),
    isBaseVolume: z.boolean(),
});

const serverPoint = z.object({
    at: z.number(),
    cpuCores: z.number(),
    cpuCoresMax: z.number(),
    cpuCapacity: z.number(),
    memoryBytes: z.number(),
    memoryBytesMax: z.number(),
    memoryCapacity: z.number(),
    diskUsedBytes: z.number(),
    diskCapacity: z.number(),
    networkInBytesPerSecond: z.number(),
    networkOutBytesPerSecond: z.number(),
});

const signedIn = { kind: "signedIn" } as const;

/** Metrics are samples, not events, so the page reads them again on an interval instead of through live changes. */
export const monitoringContracts = {
    listMonitoringComputes: defineContract({
        surface: "app",
        method: "GET",
        path: "/monitoring/computes",
        summary: "The Organization's Computes, for Monitoring's picker and to say which Fastploy can't reach",
        response: z.array(z.object({ id: z.string(), name: z.string(), status: z.string() })),
        access: signedIn,
    }),
    getServerUsage: defineContract({
        surface: "app",
        method: "GET",
        path: "/monitoring/servers",
        summary:
            "Each Server's usage now, of every ready Compute or the one named; a Compute that does not answer adds none",
        query: computeQuery,
        response: z.array(serverUsage),
        access: signedIn,
    }),
    getAppUsage: defineContract({
        surface: "app",
        method: "GET",
        path: "/monitoring/apps",
        summary: "The usage now of each App the person may read, on every Compute or the one named",
        query: computeQuery,
        response: z.array(appUsage),
        access: signedIn,
    }),
    getVolumeUsage: defineContract({
        surface: "app",
        method: "GET",
        path: "/monitoring/volumes",
        summary: "How full each Volume of the Apps the person may read is, on every Compute or the one named",
        query: computeQuery,
        response: z.array(volumeUsage),
        access: signedIn,
    }),
    getServerSeries: defineContract({
        surface: "app",
        method: "GET",
        path: "/monitoring/series",
        summary:
            "Servers' usage history over a range, oldest first: one Server's, one Compute's, or every Compute's summed",
        query: serversQuery.extend({ range: z.enum(METRIC_RANGE_KEYS as [MetricRange, ...MetricRange[]]) }),
        response: z.object({
            points: z.array(serverPoint),
            /** The Deployments of the Apps the person may read on those Compute; none for one Server. */
            markers: z.array(metricMarkerZodModel),
        }),
        access: signedIn,
    }),
    getLiveServerUsage: defineContract({
        surface: "app",
        method: "GET",
        path: "/monitoring/live",
        summary: "The same Servers' usage now, for the Live range; none while no Compute answers",
        query: serversQuery,
        response: z.object({ point: serverPoint.nullable() }),
        access: signedIn,
    }),
};

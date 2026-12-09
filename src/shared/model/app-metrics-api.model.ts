import * as z from "zod";
import { METRIC_RANGE_KEYS, type MetricRange, appMetricPointZodModel as storedAppMetricPoint } from "./metrics.model";

/** Summed over the App's Replicas. */
const appMetricPointZodModel = storedAppMetricPoint.extend({ at: z.date() });

/** Usage over a stretch of time: now, average and peak, with the peaks as shares of one Replica's limit. */
const appMetricsSummaryZodModel = z.object({
    /** Points with usage, and how many the stretch holds: fewer when the Compute was unreachable or the App is newer. */
    points: z.number(),
    expectedPoints: z.number(),
    cpu: z.object({
        nowCores: z.number().nullable(),
        avgCores: z.number().nullable(),
        peakCores: z.number().nullable(),
        /** Average and peak per Replica as a percentage of its CPU limit; null without a limit. */
        avgPercentOfLimit: z.number().nullable(),
        peakPercentOfLimit: z.number().nullable(),
    }),
    memory: z.object({
        nowBytes: z.number().nullable(),
        avgBytes: z.number().nullable(),
        peakBytes: z.number().nullable(),
        avgPercentOfLimit: z.number().nullable(),
        peakPercentOfLimit: z.number().nullable(),
    }),
    network: z.object({ inAvgBytesPerSecond: z.number().nullable(), outAvgBytesPerSecond: z.number().nullable() }),
    replicas: z.object({
        now: z.number().nullable(),
        min: z.number().nullable(),
        max: z.number().nullable(),
        minutesWithoutReady: z.number(),
    }),
    restarts: z.number(),
    /** Null for a database, which nobody reaches over HTTP, and when Fastploy could not read the App's traffic. */
    requests: z
        .object({
            total: z.number(),
            perMinute: z.number(),
            serverErrorPercent: z.number(),
            clientErrorPercent: z.number(),
            responseAvgSeconds: z.number().nullable(),
            /** The 95th percentile response time, weighted by requests, and the highest of any point. */
            responseP95Seconds: z.number().nullable(),
            responseP95MaxSeconds: z.number().nullable(),
            /** Requests traffic protection refused over the stretch, which `total` leaves out. */
            rateLimited: z.number(),
            blocked: z.number(),
        })
        .nullable(),
    volumeUsedBytes: z.number().nullable(),
});
export type AppMetricsSummary = z.infer<typeof appMetricsSummaryZodModel>;

/** Something worth acting on, in words: usage near a limit, restarts, failing or slow requests, or what a deploy changed. */
const metricFindingZodModel = z.object({
    kind: z.enum(["cpu", "memory", "restarts", "replicas", "errors", "latency", "coverage", "deployment"]),
    level: z.enum(["warn", "info"]),
    message: z.string(),
});
export type MetricFinding = z.infer<typeof metricFindingZodModel>;

const metricDeploymentZodModel = z.object({
    deploymentId: z.string(),
    at: z.date(),
    commitSha: z.string().nullable(),
    status: z.string(),
    trigger: z.string(),
});
export type MetricDeployment = z.infer<typeof metricDeploymentZodModel>;

/** Usage in the hour before a Deployment against the hour after it. */
const deploymentComparisonZodModel = z.object({
    deployment: metricDeploymentZodModel,
    before: z.object({ from: z.date(), to: z.date(), summary: appMetricsSummaryZodModel }),
    after: z.object({ from: z.date(), to: z.date(), summary: appMetricsSummaryZodModel }),
    findings: z.array(metricFindingZodModel),
});

export const appMetricsResponseZodModel = z.object({
    appId: z.string(),
    name: z.string(),
    range: z.enum(METRIC_RANGE_KEYS as [MetricRange, ...MetricRange[]]),
    from: z.date(),
    to: z.date(),
    stepSeconds: z.number(),
    /** One Replica's limits; usage is summed over the Replicas. */
    limits: z.object({ cpuCores: z.number().nullable(), memoryBytes: z.number().nullable() }),
    summary: appMetricsSummaryZodModel,
    findings: z.array(metricFindingZodModel),
    /** Deployments that started in the range, oldest first. */
    deployments: z.array(metricDeploymentZodModel),
    comparison: deploymentComparisonZodModel.nullable(),
    points: z.array(appMetricPointZodModel),
});
export type AppMetricsResponse = z.infer<typeof appMetricsResponseZodModel>;

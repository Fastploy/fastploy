import type { MetricResolution } from "@prisma/client";
import * as z from "zod";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * The chart ranges people pick from. Each stored range reads one resolution, so a chart always draws 60 to 168
 * points whatever its span. Live reads no stored rows beyond its start: it polls the Compute itself.
 */
export const METRIC_RANGES = {
    live: { label: "Live", ms: 15 * MINUTE, resolution: "MINUTE" },
    "1h": { label: "1h", ms: HOUR, resolution: "MINUTE" },
    "6h": { label: "6h", ms: 6 * HOUR, resolution: "FIVE_MINUTES" },
    "24h": { label: "24h", ms: 24 * HOUR, resolution: "FIFTEEN_MINUTES" },
    "7d": { label: "7d", ms: 7 * 24 * HOUR, resolution: "HOUR" },
    "30d": { label: "30d", ms: 30 * 24 * HOUR, resolution: "SIX_HOURS" },
} as const satisfies Record<string, { label: string; ms: number; resolution: MetricResolution }>;

export type MetricRange = keyof typeof METRIC_RANGES;

export const METRIC_RANGE_KEYS = Object.keys(METRIC_RANGES) as MetricRange[];

export function isMetricRange(value: unknown): value is MetricRange {
    return typeof value === "string" && Object.hasOwn(METRIC_RANGES, value);
}

export const RESOLUTION_MS: Record<MetricResolution, number> = {
    MINUTE,
    FIVE_MINUTES: 5 * MINUTE,
    FIFTEEN_MINUTES: 15 * MINUTE,
    HOUR,
    SIX_HOURS: 6 * HOUR,
};

/** One Server's usage, or several Servers' summed, at `at` (epoch ms, the start of the interval it covers). */
export type ServerMetricPoint = {
    at: number;
    cpuCores: number;
    cpuCoresMax: number;
    cpuCapacity: number;
    memoryBytes: number;
    memoryBytesMax: number;
    memoryCapacity: number;
    diskUsedBytes: number;
    diskCapacity: number;
    networkInBytesPerSecond: number;
    networkOutBytesPerSecond: number;
};

const perSecond = z.number().nullable();

/**
 * One App's usage at `at`, summed over its Replicas. Request figures are per second; they are null when Fastploy
 * could not read the Compute's traffic, and response times are also null when no request came in.
 */
export const appMetricPointZodModel = z.object({
    at: z.number(),
    cpuCores: z.number(),
    cpuCoresMax: z.number(),
    memoryBytes: z.number(),
    memoryBytesMax: z.number(),
    networkInBytesPerSecond: z.number(),
    networkOutBytesPerSecond: z.number(),
    replicas: z.number(),
    restarts: z.number(),
    volumeUsedBytes: z.number().nullable(),
    requestsPerSecond: perSecond,
    responses2xxPerSecond: perSecond,
    responses3xxPerSecond: perSecond,
    responses4xxPerSecond: perSecond,
    responses5xxPerSecond: perSecond,
    responseAvgSeconds: z.number().nullable(),
    responseP95Seconds: z.number().nullable(),
    /** Requests traffic protection refused before they reached the App: rate limit (429), addresses (403). */
    rateLimitedPerSecond: perSecond,
    blockedPerSecond: perSecond,
});

export type AppMetricPoint = z.infer<typeof appMetricPointZodModel>;

/** A Deployment drawn as a marker on an App's charts, coloured by how it ended or that it is still on its way. */
export const metricMarkerZodModel = z.object({
    at: z.number(),
    label: z.string(),
    result: z.enum(["succeeded", "failed", "deploying"]),
});

export type MetricMarker = z.infer<typeof metricMarkerZodModel>;

/**
 * The Organization's usage Alert levels that apply to an App, as its charts draw them: a share of its CPU and memory
 * limits, and of its requests failing with 5xx. Only rules that are on.
 */
export const appAlertLevelsZodModel = z.object({
    cpuPercent: z.number().nullable(),
    memoryPercent: z.number().nullable(),
    serverErrorsPercent: z.number().nullable(),
});

export type AppAlertLevels = z.infer<typeof appAlertLevelsZodModel>;

/** One Replica's CPU now, from the live sample of its Compute. */
export const replicaCpuZodModel = z.object({ replicaId: z.string(), cpuCores: z.number() });
export type ReplicaCpu = z.infer<typeof replicaCpuZodModel>;

/** A chart's points, oldest first, and the events drawn over them. */
export type MetricSeries<P> = { points: P[]; markers: MetricMarker[] };

/**
 * Cloudflare's view of an App's proxied hostnames over a range: `none` when it has none in a connected zone,
 * `reconnect` when a connection's grant lacks Analytics Read, `error` with Cloudflare's answer. `from` is later than
 * the range's start when the zone's plan keeps less; `mitigatedRequests` is null when Cloudflare would not say.
 */
export const cloudflareTrafficZodModel = z.discriminatedUnion("state", [
    z.object({ state: z.literal("none") }),
    z.object({ state: z.literal("reconnect"), message: z.string() }),
    z.object({ state: z.literal("error"), message: z.string() }),
    z.object({
        state: z.literal("ready"),
        hostnames: z.array(z.string()),
        from: z.number(),
        requests: z.number(),
        cachedRequests: z.number(),
        mitigatedRequests: z.number().nullable(),
        points: z.array(z.object({ at: z.number(), requests: z.number(), cachedRequests: z.number() })),
    }),
]);
export type CloudflareTraffic = z.infer<typeof cloudflareTrafficZodModel>;

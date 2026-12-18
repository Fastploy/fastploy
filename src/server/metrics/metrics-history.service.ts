import type { MetricResolution } from "@prisma/client";
import {
    type AppMetricPoint,
    METRIC_RANGES,
    type MetricMarker,
    type MetricRange,
    RESOLUTION_MS,
    type ServerMetricPoint,
} from "@/shared/model/metrics.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { forComputeLogContext } from "../utils/log-context.utils";
import type { AppUsage, ServerUsage, UsageSample } from "./usage-sample.utils";
import usageSamplerService from "./usage-sampler.service";

const MINUTE = 60_000;
/** Computes sampled at once; each takes two Agent requests per Server. */
const COMPUTE_CONCURRENCY = 8;
/** Deployments that ran or tried to: queued and cancelled ones changed nothing on the charts. */
const MARKED_STATUSES = ["BUILDING", "DEPLOYING", "APPLIED", "SUPERSEDED", "ERROR"];
/** Deployments the Servers' charts mark at most: a busy Compute deploys thousands in 30 days. */
const MAX_COMPUTE_MARKERS = 100;

function markerResult(status: string): MetricMarker["result"] {
    if (status === "ERROR") return "failed";
    return status === "BUILDING" || status === "DEPLOYING" ? "deploying" : "succeeded";
}
const ROLL_UPS: [MetricResolution, MetricResolution][] = [
    ["MINUTE", "FIVE_MINUTES"],
    ["FIVE_MINUTES", "FIFTEEN_MINUTES"],
    ["FIFTEEN_MINUTES", "HOUR"],
    ["HOUR", "SIX_HOURS"],
];

/** The counts' `integer` columns hold no more: one App's sum past it would fail every organization's roll-up. */
const MAX_COUNT = 2 ** 31 - 1;

/** Plus two rows so its first point is whole. */
export function retentionMs(resolution: MetricResolution) {
    const ranges = Object.values(METRIC_RANGES).filter((range) => range.resolution === resolution);
    return Math.max(...ranges.map(({ ms }) => ms)) + 2 * RESOLUTION_MS[resolution];
}

function floorTo(time: number, step: number) {
    return Math.floor(time / step) * step;
}

function serverRow(computeId: string, serverName: string, at: Date, usage: ServerUsage) {
    return {
        computeId,
        serverName,
        resolution: "MINUTE" as const,
        at,
        ...usage,
        cpuCoresMax: usage.cpuCores,
        memoryBytesMax: usage.memoryBytes,
    };
}

function appRow(appId: string, at: Date, usage: AppUsage) {
    return {
        appId,
        resolution: "MINUTE" as const,
        at,
        ...usage,
        cpuCoresMax: usage.cpuCores,
        memoryBytesMax: usage.memoryBytes,
    };
}

function perSecond(count: number | null, seconds: number) {
    return count === null ? null : count / seconds;
}

type AppCounts = Pick<
    AppUsage,
    | "requests"
    | "responses2xx"
    | "responses3xx"
    | "responses4xx"
    | "responses5xx"
    | "responseSecondsSum"
    | "rateLimitedRequests"
    | "blockedRequests"
>;

function trafficPoint(counts: AppCounts, seconds: number) {
    const { requests, responseSecondsSum } = counts;
    return {
        requestsPerSecond: perSecond(requests, seconds),
        responses2xxPerSecond: perSecond(counts.responses2xx, seconds),
        responses3xxPerSecond: perSecond(counts.responses3xx, seconds),
        responses4xxPerSecond: perSecond(counts.responses4xx, seconds),
        responses5xxPerSecond: perSecond(counts.responses5xx, seconds),
        responseAvgSeconds: requests && responseSecondsSum !== null ? responseSecondsSum / requests : null,
        rateLimitedPerSecond: perSecond(counts.rateLimitedRequests, seconds),
        blockedPerSecond: perSecond(counts.blockedRequests, seconds),
    };
}

export function appLivePoint(usage: UsageSample, appId: string): AppMetricPoint | undefined {
    const app = usage.apps.get(appId);
    if (!app) return undefined;
    return {
        at: usage.at,
        cpuCores: app.cpuCores,
        cpuCoresMax: app.cpuCores,
        memoryBytes: app.memoryBytes,
        memoryBytesMax: app.memoryBytes,
        networkInBytesPerSecond: app.networkInBytesPerSecond,
        networkOutBytesPerSecond: app.networkOutBytesPerSecond,
        replicas: app.replicas,
        restarts: app.restarts,
        volumeUsedBytes: app.volumeUsedBytes,
        responseP95Seconds: app.responseP95Seconds,
        ...trafficPoint(app, usage.intervalSeconds),
    };
}

export function serversLivePoint(usages: UsageSample[], serverName?: string): ServerMetricPoint | undefined {
    const servers = usages.flatMap((usage) =>
        [...usage.servers]
            .filter(([name]) => serverName === undefined || name === serverName)
            .map(([, server]) => server),
    );
    if (servers.length === 0) return undefined;
    const sum = (pick: (server: ServerUsage) => number) => servers.reduce((total, server) => total + pick(server), 0);
    return {
        at: Math.max(...usages.map(({ at }) => at)),
        cpuCores: sum((server) => server.cpuCores),
        cpuCoresMax: sum((server) => server.cpuCores),
        cpuCapacity: sum((server) => server.cpuCapacity),
        memoryBytes: sum((server) => server.memoryBytes),
        memoryBytesMax: sum((server) => server.memoryBytes),
        memoryCapacity: sum((server) => server.memoryCapacity),
        diskUsedBytes: sum((server) => server.diskUsedBytes),
        diskCapacity: sum((server) => server.diskCapacity),
        networkInBytesPerSecond: sum((server) => server.networkInBytesPerSecond),
        networkOutBytesPerSecond: sum((server) => server.networkOutBytesPerSecond),
    };
}

/**
 * Every minute each ready Compute is sampled into MINUTE rows; every five minutes they roll up, and every hour rows
 * past retention go, so a Server or App holds about 500 rows whatever its age.
 */
class MetricsHistoryService {
    async collect() {
        const computes = await dataAccess.client.compute.findMany({ where: { status: "READY" }, select: { id: true } });
        await mapConcurrent(computes, COMPUTE_CONCURRENCY, ({ id }) =>
            forComputeLogContext(id, () =>
                this.collectCompute(id).catch((error) =>
                    console.warn(`[Metrics] Usage of Compute ${id} not recorded`, error),
                ),
            ),
        );
    }

    private async collectCompute(computeId: string) {
        const usage = await usageSamplerService.sample(computeId, "history");
        if (!usage) return;
        // A sample right after the minute turns covers the minute before it.
        const at = new Date(floorTo(usage.at, MINUTE) - MINUTE);
        const appIds = [...usage.apps.keys()];
        // Apps deleted since the sample was read have no row to point to.
        const existing = new Set(
            (await dataAccess.client.app.findMany({ where: { id: { in: appIds } }, select: { id: true } })).map(
                ({ id }) => id,
            ),
        );
        await dataAccess.client.$transaction([
            dataAccess.client.serverMetric.createMany({
                data: [...usage.servers].map(([name, server]) => serverRow(computeId, name, at, server)),
                skipDuplicates: true,
            }),
            dataAccess.client.appMetric.createMany({
                data: [...usage.apps]
                    .filter(([appId]) => existing.has(appId))
                    .map(([appId, app]) => appRow(appId, at, app)),
                skipDuplicates: true,
            }),
        ]);
    }

    /** Redoing the last two intervals picks up rows that arrived late; a missed run is made up by the next. */
    async rollUp(now = Date.now()) {
        for (const [from, to] of ROLL_UPS) {
            // Each resolution rolls up from the one the previous iteration just wrote
            await this.rollUpInto(from, to, now);
        }
    }

    private async rollUpInto(from: MetricResolution, to: MetricResolution, now: number) {
        const step = RESOLUTION_MS[to];
        const until = new Date(floorTo(now, step));
        const since = new Date(until.getTime() - 2 * step);
        const interval = `${step / 1000} seconds`;
        await dataAccess.client.$executeRaw`
                INSERT INTO "ServerMetric" ("computeId", "serverName", "resolution", "at", "cpuCores", "cpuCoresMax",
                    "cpuCapacity", "memoryBytes", "memoryBytesMax", "memoryCapacity", "diskUsedBytes", "diskCapacity",
                    "networkInBytesPerSecond", "networkOutBytesPerSecond")
                SELECT "computeId", "serverName", ${to}::"MetricResolution",
                    date_bin(${interval}::interval, "at", TIMESTAMP '2000-01-01') AS bucket,
                    avg("cpuCores"), max("cpuCoresMax"), max("cpuCapacity"), avg("memoryBytes"), max("memoryBytesMax"),
                    max("memoryCapacity"), max("diskUsedBytes"), max("diskCapacity"), avg("networkInBytesPerSecond"),
                    avg("networkOutBytesPerSecond")
                FROM "ServerMetric"
                WHERE "resolution" = ${from}::"MetricResolution" AND "at" >= ${since} AND "at" < ${until}
                GROUP BY "computeId", "serverName", bucket
                ON CONFLICT ("computeId", "serverName", "resolution", "at") DO UPDATE SET
                    "cpuCores" = EXCLUDED."cpuCores", "cpuCoresMax" = EXCLUDED."cpuCoresMax",
                    "cpuCapacity" = EXCLUDED."cpuCapacity", "memoryBytes" = EXCLUDED."memoryBytes",
                    "memoryBytesMax" = EXCLUDED."memoryBytesMax", "memoryCapacity" = EXCLUDED."memoryCapacity",
                    "diskUsedBytes" = EXCLUDED."diskUsedBytes", "diskCapacity" = EXCLUDED."diskCapacity",
                    "networkInBytesPerSecond" = EXCLUDED."networkInBytesPerSecond",
                    "networkOutBytesPerSecond" = EXCLUDED."networkOutBytesPerSecond"`;
        await dataAccess.client.$executeRaw`
                INSERT INTO "AppMetric" ("appId", "resolution", "at", "cpuCores", "cpuCoresMax", "memoryBytes",
                    "memoryBytesMax", "networkInBytesPerSecond", "networkOutBytesPerSecond", "replicas", "restarts",
                    "volumeUsedBytes", "requests", "responses2xx", "responses3xx", "responses4xx", "responses5xx",
                    "responseSecondsSum", "responseP95Seconds", "rateLimitedRequests", "blockedRequests")
                SELECT "appId", ${to}::"MetricResolution",
                    date_bin(${interval}::interval, "at", TIMESTAMP '2000-01-01') AS bucket,
                    avg("cpuCores"), max("cpuCoresMax"), avg("memoryBytes"), max("memoryBytesMax"),
                    avg("networkInBytesPerSecond"), avg("networkOutBytesPerSecond"), avg("replicas"), LEAST(sum("restarts"), ${MAX_COUNT}),
                    max("volumeUsedBytes"), LEAST(sum("requests"), ${MAX_COUNT}), LEAST(sum("responses2xx"), ${MAX_COUNT}), LEAST(sum("responses3xx"), ${MAX_COUNT}),
                    LEAST(sum("responses4xx"), ${MAX_COUNT}), LEAST(sum("responses5xx"), ${MAX_COUNT}), sum("responseSecondsSum"),
                    sum("responseP95Seconds" * "requests") / nullif(sum("requests") FILTER (WHERE "responseP95Seconds" IS NOT NULL), 0),
                    LEAST(sum("rateLimitedRequests"), ${MAX_COUNT}), LEAST(sum("blockedRequests"), ${MAX_COUNT})
                FROM "AppMetric"
                WHERE "resolution" = ${from}::"MetricResolution" AND "at" >= ${since} AND "at" < ${until}
                GROUP BY "appId", bucket
                ON CONFLICT ("appId", "resolution", "at") DO UPDATE SET
                    "cpuCores" = EXCLUDED."cpuCores", "cpuCoresMax" = EXCLUDED."cpuCoresMax",
                    "memoryBytes" = EXCLUDED."memoryBytes", "memoryBytesMax" = EXCLUDED."memoryBytesMax",
                    "networkInBytesPerSecond" = EXCLUDED."networkInBytesPerSecond",
                    "networkOutBytesPerSecond" = EXCLUDED."networkOutBytesPerSecond",
                    "replicas" = EXCLUDED."replicas", "restarts" = EXCLUDED."restarts",
                    "volumeUsedBytes" = EXCLUDED."volumeUsedBytes", "requests" = EXCLUDED."requests",
                    "responses2xx" = EXCLUDED."responses2xx", "responses3xx" = EXCLUDED."responses3xx",
                    "responses4xx" = EXCLUDED."responses4xx", "responses5xx" = EXCLUDED."responses5xx",
                    "responseSecondsSum" = EXCLUDED."responseSecondsSum",
                    "responseP95Seconds" = EXCLUDED."responseP95Seconds",
                    "rateLimitedRequests" = EXCLUDED."rateLimitedRequests",
                    "blockedRequests" = EXCLUDED."blockedRequests"`;
    }

    async prune(now = Date.now()) {
        await Promise.all(
            (Object.keys(RESOLUTION_MS) as MetricResolution[]).flatMap((resolution) => {
                const where = { resolution, at: { lt: new Date(now - retentionMs(resolution)) } };
                return [
                    dataAccess.client.serverMetric.deleteMany({ where }),
                    dataAccess.client.appMetric.deleteMany({ where }),
                ];
            }),
        );
    }

    /** Peaks add up each Server's own peak. */
    async serverSeries(computeIds: string[], range: MetricRange, serverName?: string, now = Date.now()) {
        const { resolution, ms } = METRIC_RANGES[range];
        const groups = await dataAccess.client.serverMetric.groupBy({
            by: ["at"],
            where: { computeId: { in: computeIds }, serverName, resolution, at: { gte: new Date(now - ms) } },
            _sum: {
                cpuCores: true,
                cpuCoresMax: true,
                cpuCapacity: true,
                memoryBytes: true,
                memoryBytesMax: true,
                memoryCapacity: true,
                diskUsedBytes: true,
                diskCapacity: true,
                networkInBytesPerSecond: true,
                networkOutBytesPerSecond: true,
            },
            orderBy: { at: "asc" },
        });
        return groups.map(
            ({ at, _sum }): ServerMetricPoint => ({
                at: at.getTime(),
                cpuCores: _sum.cpuCores ?? 0,
                cpuCoresMax: _sum.cpuCoresMax ?? 0,
                cpuCapacity: _sum.cpuCapacity ?? 0,
                memoryBytes: _sum.memoryBytes ?? 0,
                memoryBytesMax: _sum.memoryBytesMax ?? 0,
                memoryCapacity: _sum.memoryCapacity ?? 0,
                diskUsedBytes: _sum.diskUsedBytes ?? 0,
                diskCapacity: _sum.diskCapacity ?? 0,
                networkInBytesPerSecond: _sum.networkInBytesPerSecond ?? 0,
                networkOutBytesPerSecond: _sum.networkOutBytesPerSecond ?? 0,
            }),
        );
    }

    async appSeries(appId: string, range: MetricRange, now = Date.now()): Promise<AppMetricPoint[]> {
        const { resolution, ms } = METRIC_RANGES[range];
        return this.appWindow(appId, resolution, new Date(now - ms));
    }

    async appWindow(appId: string, resolution: MetricResolution, from: Date, until?: Date): Promise<AppMetricPoint[]> {
        const seconds = RESOLUTION_MS[resolution] / 1000;
        const rows = await dataAccess.client.appMetric.findMany({
            where: { appId, resolution, at: { gte: from, lt: until } },
            omit: { appId: true, resolution: true },
            orderBy: { at: "asc" },
        });
        return rows.map(
            ({
                at,
                requests,
                responses2xx,
                responses3xx,
                responses4xx,
                responses5xx,
                responseSecondsSum,
                rateLimitedRequests,
                blockedRequests,
                ...row
            }) => ({
                ...row,
                at: at.getTime(),
                ...trafficPoint(
                    {
                        requests,
                        responses2xx,
                        responses3xx,
                        responses4xx,
                        responses5xx,
                        responseSecondsSum,
                        rateLimitedRequests,
                        blockedRequests,
                    },
                    seconds,
                ),
            }),
        );
    }

    async deploymentMarkers(appId: string, range: MetricRange, now = Date.now()): Promise<MetricMarker[]> {
        const deployments = await this.appDeployments(appId, new Date(now - METRIC_RANGES[range].ms));
        return deployments.map(({ createdAt, status, gitCommitHash, trigger }) => ({
            at: createdAt.getTime(),
            label: gitCommitHash ? `Deployed ${gitCommitHash.slice(0, 7)}` : `Deployed (${trigger})`,
            result: markerResult(status),
        }));
    }

    /**
     * The newest Deployments on these Compute in the range, oldest first, for the Servers' charts, each named with its
     * App. Given `appIds`, only those Apps' Deployments count, so the cap never spends itself on Apps the person may not read.
     */
    async computeDeploymentMarkers(
        computeIds: string[],
        range: MetricRange,
        { appIds, now = Date.now() }: { appIds?: string[]; now?: number } = {},
    ) {
        if (computeIds.length === 0 || appIds?.length === 0) return [];
        const deployments = await dataAccess.client.appDeployment.findMany({
            where: {
                app: { environment: { computeId: { in: computeIds } } },
                ...(appIds ? { appId: { in: appIds } } : {}),
                createdAt: { gte: new Date(now - METRIC_RANGES[range].ms) },
                status: { in: MARKED_STATUSES },
            },
            select: {
                appId: true,
                createdAt: true,
                status: true,
                gitCommitHash: true,
                app: { select: { name: true } },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: MAX_COMPUTE_MARKERS,
        });
        return deployments.toReversed().map(({ appId, createdAt, status, gitCommitHash, app }) => ({
            appId,
            at: createdAt.getTime(),
            label: gitCommitHash ? `${app.name} deployed ${gitCommitHash.slice(0, 7)}` : `${app.name} deployed`,
            result: markerResult(status),
        }));
    }

    async appDeployments(appId: string, from: Date) {
        return dataAccess.client.appDeployment.findMany({
            where: { appId, createdAt: { gte: from }, status: { in: MARKED_STATUSES } },
            select: { id: true, createdAt: true, status: true, gitCommitHash: true, trigger: true },
            orderBy: { createdAt: "asc" },
        });
    }
}

const metricsHistoryService = new MetricsHistoryService();
export default metricsHistoryService;

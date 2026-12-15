import { useCallback, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import {
    formatMetricBytes,
    formatMetricCores,
    formatMetricRate,
    formatNumber,
    formatRequestRate,
    formatResponseTime,
} from "@/shared/format/number";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { AppMetricPoint, MetricMarker, MetricRange } from "@/shared/model/metrics.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { MetricChartCard, MetricRangePicker } from "@/web/components/custom/metric-chart-card";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useMetricSeries } from "@/web/lib/hooks/use-metric-series";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { RefreshNote } from "@/web/pages/monitoring/use-monitoring-refresh";
import { CloudflareTrafficCard } from "./cloudflare-traffic-card";

const PRIMARY = "hsl(var(--chart-2))";
const SECONDARY = "hsl(var(--chart-1))";
const STATUS_SERIES = [
    { key: "responses2xxPerSecond", label: "2xx", color: "hsl(var(--success))" },
    { key: "responses3xxPerSecond", label: "3xx", color: "hsl(var(--chart-5))" },
    { key: "responses4xxPerSecond", label: "4xx", color: "hsl(var(--warning))" },
    { key: "responses5xxPerSecond", label: "5xx", color: "hsl(var(--danger))" },
];
const REFUSED_SERIES = [
    { key: "rateLimitedPerSecond", label: "Rate limited (429)", color: "hsl(var(--warning))" },
    { key: "blockedPerSecond", label: "Address not allowed (403)", color: "hsl(var(--danger))" },
] as const;

/** The App's usage over the range picked here, summed over its Replicas. */
export default function MonitoringTab({ app }: { app: AppExtendedModel }) {
    const [range, setRange] = useState<MetricRange>("1h");
    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-copy-13 text-muted-foreground">
                    Every Replica together. Lines mark Deployments; hover one to see it.
                </p>
                <MetricRangePicker value={range} onChange={setRange} />
            </div>
            <AppUsageCharts key={range} app={app} range={range} />
        </div>
    );
}

function sumOf(points: AppMetricPoint[], pick: (point: AppMetricPoint) => number | null) {
    return points.reduce((total, point) => total + (pick(point) ?? 0), 0);
}

/** The latest point's request rate, and how many of the range's requests failed with a 5xx. */
function trafficSummary(points: AppMetricPoint[], latest: AppMetricPoint | undefined) {
    const requests = sumOf(points, (point) => point.requestsPerSecond);
    const failed = sumOf(points, (point) => point.responses5xxPerSecond);
    const share = requests > 0 ? (failed / requests) * 100 : 0;
    return {
        headline: latest?.requestsPerSecond != null ? formatRequestRate(latest.requestsPerSecond) : undefined,
        detail: requests > 0 ? `${Number(share.toFixed(share < 1 ? 2 : 1))}% server errors in this range` : undefined,
    };
}

type ChartsProps = {
    shared: { range: MetricRange; now: number; points: AppMetricPoint[] | undefined; markers: MetricMarker[] };
    latest: AppMetricPoint | undefined;
};

function AppUsageCharts({ app, range }: { app: AppExtendedModel; range: MetricRange }) {
    const { client } = useApiContext();
    const loadSeries = useCallback(
        (selected: MetricRange) =>
            client.call(appContracts.getAppMetrics, { params: { appId: app.id }, query: { range: selected } }),
        [client, app.id],
    );
    const loadLive = useCallback(
        () => client.call(appContracts.getLiveAppMetrics, { params: { appId: app.id } }),
        [client, app.id],
    );
    const { series, stale, now } = useMetricSeries(range, loadSeries, loadLive);
    const points = series?.points;
    const charts = { shared: { range, now, points, markers: series?.markers ?? [] }, latest: points?.at(-1) };
    return (
        <div className="@container space-y-2">
            <RefreshNote stale={stale} />
            <div className="grid gap-4 @3xl:grid-cols-2">
                <ResourceCharts {...charts} app={app} />
                {app.appType === "APP" && <TrafficCharts {...charts} />}
                {app.appType === "APP" && <RefusedChart {...charts} app={app} />}
                {app.appType === "APP" && <CloudflareTrafficCard appId={app.id} range={range} />}
                <ReplicaCharts {...charts} appId={app.id} />
            </div>
        </div>
    );
}

/**
 * A Replica's limit as the chart draws it: usage is every Replica's together, so the line is the limit times the
 * Replicas ready now.
 */
function chartLimit(limit: number | undefined, replicas: number, format: (value: number) => string) {
    if (!limit) return { detail: "No limit", limit: undefined };
    if (replicas <= 1) return { detail: `Limit ${format(limit)}`, limit: { value: limit, label: "Limit" } };
    return {
        detail: `Limit ${format(limit)} per Replica`,
        limit: { value: limit * replicas, label: `Limit × ${replicas}` },
    };
}

/** CPU and memory against the App's limits, and its network traffic. */
function ResourceCharts({ shared, latest, app }: ChartsProps & { app: AppExtendedModel }) {
    const replicas = Math.max(1, Math.round(latest?.replicas ?? 1));
    const cpu = chartLimit(app.cpuLimit ? app.cpuLimit / 1000 : undefined, replicas, formatMetricCores);
    const memory = chartLimit(
        app.memoryLimit ? SizeConverter.fromMegabytesToBytes(app.memoryLimit) : undefined,
        replicas,
        formatMetricBytes,
    );
    return (
        <>
            <MetricChartCard
                {...shared}
                title="CPU"
                headline={latest && formatMetricCores(latest.cpuCores)}
                detail={cpu.detail}
                series={[{ key: "cpuCores", label: "CPU", color: PRIMARY }]}
                format={formatMetricCores}
                limit={cpu.limit}
            />
            <MetricChartCard
                {...shared}
                title="Memory"
                headline={latest && formatMetricBytes(latest.memoryBytes)}
                detail={memory.detail}
                series={[{ key: "memoryBytes", label: "Memory", color: PRIMARY }]}
                format={formatMetricBytes}
                bytes
                limit={memory.limit}
            />
            <MetricChartCard
                {...shared}
                title="Network"
                headline={latest && `${formatMetricRate(latest.networkInBytesPerSecond)} in`}
                detail={latest && `${formatMetricRate(latest.networkOutBytesPerSecond)} out`}
                series={[
                    { key: "networkInBytesPerSecond", label: "In", color: PRIMARY },
                    { key: "networkOutBytesPerSecond", label: "Out", color: SECONDARY },
                ]}
                format={formatMetricRate}
                bytes
            />
        </>
    );
}

/** Requests by status and response times, for Apps people reach over HTTP. */
function TrafficCharts({ shared, latest }: ChartsProps) {
    const { points } = shared;
    // Points without request figures come from a Compute whose proxy could not be read: nothing to draw.
    const measured = points && (points.some((point) => point.requestsPerSecond !== null) ? points : []);
    const traffic = points ? trafficSummary(points, latest) : undefined;
    const p95 = latest?.responseP95Seconds;
    return (
        <>
            <MetricChartCard
                {...shared}
                points={measured}
                title="Requests"
                headline={traffic?.headline}
                detail={traffic?.detail}
                series={STATUS_SERIES}
                kind="stacked-bar"
                format={formatRequestRate}
                emptyText="No requests measured yet. Requests show for Apps people reach through a domain."
            />
            <MetricChartCard
                {...shared}
                points={measured}
                title="Response time"
                headline={p95 != null ? formatResponseTime(p95) : undefined}
                detail="95th percentile; average below it"
                series={[
                    { key: "responseP95Seconds", label: "95th percentile", color: SECONDARY },
                    { key: "responseAvgSeconds", label: "Average", color: PRIMARY },
                ]}
                format={formatResponseTime}
                emptyText="No requests measured yet."
            />
        </>
    );
}

/**
 * Requests the App's traffic protection answered itself, which the Requests chart leaves out: they never reached the
 * App. Shown while traffic protection is on, or when the range still has some from before it was turned off.
 */
function RefusedChart({ shared, app }: ChartsProps & { app: AppExtendedModel }) {
    const { points } = shared;
    const refused = points
        ? Math.round(
              REFUSED_SERIES.reduce(
                  (total, { key }) => total + sumOf(points, (point) => point[key]) * pointSeconds(points),
                  0,
              ),
          )
        : 0;
    const on = app.rateLimit !== "OFF" || app.allowedAddresses.length > 0;
    if (!on && refused === 0) return null;
    return (
        <MetricChartCard
            {...shared}
            title="Refused requests"
            headline={points ? `${formatNumber(refused)} in this range` : undefined}
            detail="Answered by traffic protection before they reached the App"
            series={[...REFUSED_SERIES]}
            kind="stacked-bar"
            format={formatRequestRate}
            emptyText="No requests measured yet."
        />
    );
}

/** The seconds one point covers, from the distance between the first two; a minute for a single point. */
function pointSeconds(points: AppMetricPoint[]) {
    return points.length > 1 ? (points[1].at - points[0].at) / 1000 : 60;
}

function restartsText(restarts: number) {
    if (restarts === 0) return "No restarts in this range";
    return `${restarts} ${restarts === 1 ? "restart" : "restarts"} in this range`;
}

/**
 * The Replicas ready now, from the live status the Overview's count reads, so the two always agree: the chart's own
 * points come a minute apart.
 */
function readyNow(live: AppLiveStatusModel | undefined) {
    if (live?.replicas === undefined) return undefined;
    // In the order `replicaSummary` reads them, so a stopped App on a Compute that can't be reached reads Stopped in both.
    if (live.replicas === 0) return "Stopped";
    if (live.deploymentStatus === "UNKNOWN") return "Unknown";
    return `${live.readyReplicas ?? 0} of ${live.replicas} ready`;
}

/** Ready Replicas with the range's restarts, and the space the App's Volumes use when it has any. */
function ReplicaCharts({ shared, latest, appId }: ChartsProps & { appId: string }) {
    const live = useAppStatus((state) => state.appStatus.get(appId));
    const { points } = shared;
    const hasVolume = points?.some((point) => point.volumeUsedBytes !== null) ?? false;
    // An even top above the most Replicas keeps every axis tick a whole number.
    const mostReplicas = points ? Math.max(0, ...points.map((point) => point.replicas)) : 0;
    const volume = latest?.volumeUsedBytes;
    return (
        <>
            <MetricChartCard
                {...shared}
                title="Replicas"
                headline={readyNow(live)}
                detail={restartsText(points ? sumOf(points, (point) => point.restarts) : 0)}
                series={[{ key: "replicas", label: "Ready Replicas", color: PRIMARY }]}
                format={(value) => `${Number(value.toFixed(1))}`}
                curve="stepAfter"
                maxValue={2 * Math.ceil((mostReplicas + 1) / 2)}
            />
            {hasVolume && (
                <MetricChartCard
                    {...shared}
                    title="Volume"
                    headline={volume != null ? formatMetricBytes(volume) : undefined}
                    detail="Used by the App's Volumes"
                    series={[{ key: "volumeUsedBytes", label: "Used", color: PRIMARY }]}
                    format={formatMetricBytes}
                    bytes
                />
            )}
        </>
    );
}

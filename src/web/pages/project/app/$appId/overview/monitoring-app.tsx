import { type ComponentProps, useCallback, useState } from "react";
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
import { MetricChartBody, MetricLegend, MetricRangePicker } from "@/web/components/custom/metric-chart-card";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Skeleton } from "@/web/components/ui/skeleton";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useMetricSeries } from "@/web/lib/hooks/use-metric-series";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { RefreshNote } from "@/web/pages/monitoring/use-monitoring-refresh";
import { CloudflareTrafficCard } from "./cloudflare-traffic-card";

const PRIMARY = "var(--chart-1)";
const SECONDARY = "var(--chart-2)";
const STATUS_SERIES = [
    { key: "responses2xxPerSecond", label: "2xx", color: "var(--success)" },
    { key: "responses3xxPerSecond", label: "3xx", color: "var(--chart-5)" },
    { key: "responses4xxPerSecond", label: "4xx", color: "var(--warning)" },
    { key: "responses5xxPerSecond", label: "5xx", color: "var(--danger)" },
];
const REFUSED_SERIES = [
    { key: "rateLimitedPerSecond", label: "Rate limited (429)", color: "var(--warning)" },
    { key: "blockedPerSecond", label: "Address not allowed (403)", color: "var(--danger)" },
] as const;

/**
 * The App's usage over the range picked here, summed over its Replicas: a tile per measure with its value now, and the
 * chart of the tile picked under them.
 */
export default function MonitoringTab({ app }: { app: AppExtendedModel }) {
    const [range, setRange] = useState<MetricRange>("1h");
    const [measure, setMeasure] = useState("cpu");
    return (
        <section className="sp-section" aria-labelledby="app-usage-title">
            <div className="sp-heading">
                <h3 id="app-usage-title">Usage</h3>
                <HelpHint label="About usage">
                    Every Replica together. Lines mark Deployments; hover one to see it.
                </HelpHint>
                <span className="actions">
                    <MetricRangePicker value={range} onChange={setRange} />
                </span>
            </div>
            <AppUsageCharts key={range} app={app} range={range} measure={measure} onMeasure={setMeasure} />
        </section>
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

type Shared = { range: MetricRange; now: number; points: AppMetricPoint[] | undefined; markers: MetricMarker[] };

/** One tile of the Usage strip and the chart it opens: its value now and a line under it, then its series. */
type Measure = Omit<ComponentProps<typeof MetricChartBody>, keyof Shared> & {
    id: string;
    label: string;
    headline?: string;
    detail?: string;
    points?: AppMetricPoint[];
};

function AppUsageCharts({
    app,
    range,
    measure,
    onMeasure,
}: {
    app: AppExtendedModel;
    range: MetricRange;
    measure: string;
    onMeasure: (id: string) => void;
}) {
    const { client } = useApiContext();
    const ready = useAppStatus((state) => readyNow(state.appStatus.get(app.id)));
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
    const shared: Shared = { range, now, points, markers: series?.markers ?? [] };
    const latest = points?.at(-1);
    // In the design's order: what it uses, what it serves, then how it moves and runs.
    const [cpu, memory, network] = resourceMeasures(latest, app);
    const measures = [
        cpu,
        memory,
        ...(app.appType === "APP" ? trafficMeasures(points, latest) : []),
        network,
        ...replicaMeasures(app, points, latest, ready),
    ];
    const picked = measures.find(({ id }) => id === measure) ?? measures[0];
    return (
        <div className="space-y-3">
            <RefreshNote stale={stale} />
            <UsageTiles measures={measures} picked={picked.id} loading={!points} onPick={onMeasure} />
            <UsageChart shared={shared} measure={picked} />
            {app.appType === "APP" && (
                <div className="@container grid gap-4 pt-3 @3xl:grid-cols-2">
                    <RefusedChart shared={shared} app={app} />
                    <CloudflareTrafficCard appId={app.id} range={range} />
                </div>
            )}
        </div>
    );
}

/** The strip of measures; the tile picked is the chart under it. Rows of up to four, two on a phone. */
function UsageTiles({
    measures,
    picked,
    loading,
    onPick,
}: {
    measures: Measure[];
    picked: string;
    loading: boolean;
    onPick: (id: string) => void;
}) {
    const columns = measures.length <= 4 ? measures.length : Math.ceil(measures.length / 2);
    return (
        <div className="stats usage" data-columns={columns}>
            {measures.map(({ id, label, headline, detail }) => (
                <button
                    key={id}
                    type="button"
                    className="stat focus-visible:focus-ring-inset"
                    aria-pressed={id === picked}
                    aria-controls="app-usage-chart"
                    onClick={() => onPick(id)}
                >
                    <span className="stat-label">{label}</span>
                    <span className="stat-value">
                        {headline ?? (loading ? <Skeleton className="h-6 w-16" /> : "—")}
                    </span>
                    {detail && <span className="stat-ctx">{detail}</span>}
                </button>
            ))}
        </div>
    );
}

/** The picked measure over the range, with its legend when it draws several series. */
function UsageChart({ shared, measure }: { shared: Shared; measure: Measure }) {
    const { id, label, headline, detail, points, ...chart } = measure;
    return (
        <section id="app-usage-chart" aria-label={`${label} chart`} data-measure={id}>
            <MetricChartBody {...shared} points={points ?? shared.points} {...chart} />
            {(chart.series.length > 1 || shared.markers.length > 0) && (
                <div className="sp-legend">
                    {chart.series.length > 1 && <MetricLegend series={chart.series} />}
                    {shared.markers.length > 0 && <MarkerLegend />}
                </div>
            )}
        </section>
    );
}

/** What the chart's upright lines mean: a Deployment, red when it failed. */
function MarkerLegend() {
    return (
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-copy-13 text-muted-foreground">
            <li>Deployments</li>
            {[
                { label: "Succeeded", color: "var(--muted-foreground)" },
                { label: "Failed", color: "var(--danger)" },
            ].map(({ label, color }) => (
                <li key={label} className="flex items-center gap-2">
                    <span className="h-3 w-0.5 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
                    {label}
                </li>
            ))}
        </ul>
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
function resourceMeasures(latest: AppMetricPoint | undefined, app: AppExtendedModel): Measure[] {
    const replicas = Math.max(1, Math.round(latest?.replicas ?? 1));
    const cpu = chartLimit(app.cpuLimit ? app.cpuLimit / 1000 : undefined, replicas, formatMetricCores);
    const memory = chartLimit(
        app.memoryLimit ? SizeConverter.fromMegabytesToBytes(app.memoryLimit) : undefined,
        replicas,
        formatMetricBytes,
    );
    return [
        {
            id: "cpu",
            label: "CPU",
            headline: latest && formatMetricCores(latest.cpuCores),
            detail: cpu.detail,
            series: [{ key: "cpuCores", label: "CPU", color: PRIMARY }],
            format: formatMetricCores,
            limit: cpu.limit,
        },
        {
            id: "memory",
            label: "Memory",
            headline: latest && formatMetricBytes(latest.memoryBytes),
            detail: memory.detail,
            series: [{ key: "memoryBytes", label: "Memory", color: PRIMARY }],
            format: formatMetricBytes,
            bytes: true,
            limit: memory.limit,
        },
        {
            id: "network",
            label: "Network",
            headline: latest && `${formatMetricRate(latest.networkInBytesPerSecond)} in`,
            detail: latest && `${formatMetricRate(latest.networkOutBytesPerSecond)} out`,
            series: [
                { key: "networkInBytesPerSecond", label: "In", color: PRIMARY },
                { key: "networkOutBytesPerSecond", label: "Out", color: SECONDARY },
            ],
            format: formatMetricRate,
            bytes: true,
        },
    ];
}

/** Requests by status and response times, for Apps people reach over HTTP. */
function trafficMeasures(points: AppMetricPoint[] | undefined, latest: AppMetricPoint | undefined): Measure[] {
    // Points without request figures come from a Compute whose proxy could not be read: nothing to draw.
    const measured = points && (points.some((point) => point.requestsPerSecond !== null) ? points : []);
    const traffic = points ? trafficSummary(points, latest) : undefined;
    const p95 = latest?.responseP95Seconds;
    return [
        {
            id: "requests",
            label: "Requests",
            points: measured,
            headline: traffic?.headline,
            detail: traffic?.detail,
            series: STATUS_SERIES,
            kind: "stacked-bar",
            format: formatRequestRate,
            emptyText: "No requests measured yet. Requests show for Apps people reach through a domain.",
        },
        {
            id: "response-time",
            label: "Response time",
            points: measured,
            headline: p95 != null ? formatResponseTime(p95) : undefined,
            detail: "95th percentile; average below it",
            series: [
                { key: "responseP95Seconds", label: "95th percentile", color: SECONDARY },
                { key: "responseAvgSeconds", label: "Average", color: PRIMARY },
            ],
            format: formatResponseTime,
            emptyText: "No requests measured yet.",
        },
    ];
}

/**
 * Requests the App's traffic protection answered itself, which the Requests chart leaves out: they never reached the
 * App. Shown while traffic protection is on, or when the range still has some from before it was turned off.
 */
function RefusedChart({ shared, app }: { shared: Shared; app: AppExtendedModel }) {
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
    const totals = points
        ? REFUSED_SERIES.map(({ key, label, color }) => ({
              key,
              color,
              label: `${label} ${formatNumber(Math.round(sumOf(points, (point) => point[key]) * pointSeconds(points)))}`,
          }))
        : [...REFUSED_SERIES];
    return (
        <section className="min-w-0" aria-labelledby="app-refused-title">
            <div className="sp-heading">
                <h4 id="app-refused-title">Refused requests</h4>
                <HelpHint label="About refused requests">
                    Answered by traffic protection before they reached the App, so the Requests chart leaves them out.
                </HelpHint>
                <span className="actions text-copy-12 text-muted-foreground">
                    {points ? `${formatNumber(refused)} in this range` : undefined}
                </span>
            </div>
            <MetricChartBody
                {...shared}
                series={[...REFUSED_SERIES]}
                format={formatRequestRate}
                emptyText="No requests measured yet."
            />
            <div className="sp-legend">
                <MetricLegend series={totals} />
            </div>
        </section>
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
function replicaMeasures(
    app: AppExtendedModel,
    points: AppMetricPoint[] | undefined,
    latest: AppMetricPoint | undefined,
    ready: string | undefined,
): Measure[] {
    // Known before the points load, so the strip keeps its tiles.
    const hasVolume = app.appVolumes.length > 0;
    // An even top above the most Replicas keeps every axis tick a whole number.
    const mostReplicas = points ? Math.max(0, ...points.map((point) => point.replicas)) : 0;
    const volume = latest?.volumeUsedBytes;
    const replicas: Measure = {
        id: "replicas",
        label: "Replicas",
        headline: ready,
        detail: restartsText(points ? sumOf(points, (point) => point.restarts) : 0),
        series: [{ key: "replicas", label: "Ready Replicas", color: PRIMARY }],
        format: (value) => `${Number(value.toFixed(1))}`,
        curve: "stepAfter",
        maxValue: 2 * Math.ceil((mostReplicas + 1) / 2),
    };
    if (!hasVolume) return [replicas];
    return [
        replicas,
        {
            id: "volume",
            label: "Volume",
            headline: volume != null ? formatMetricBytes(volume) : undefined,
            detail: "Used by the App's Volumes",
            series: [{ key: "volumeUsedBytes", label: "Used", color: PRIMARY }],
            format: formatMetricBytes,
            bytes: true,
        },
    ];
}

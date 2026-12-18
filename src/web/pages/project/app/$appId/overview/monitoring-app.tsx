import { useCallback, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { formatNumber, formatPerSecond } from "@/shared/format/number";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppMetricPoint, MetricMarker, MetricRange } from "@/shared/model/metrics.model";
import {
    ChartMarksLegend,
    MetricChartBody,
    MetricLegend,
    MetricRangePicker,
} from "@/web/components/custom/metric-chart-card";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Skeleton } from "@/web/components/ui/skeleton";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useMetricSeries } from "@/web/lib/hooks/use-metric-series";
import { useTabNavigation } from "@/web/lib/hooks/use-tab-navigation";
import { RefreshNote } from "@/web/pages/monitoring/use-monitoring-refresh";
import { CloudflareTrafficCard } from "./cloudflare-traffic-card";
import { type UsageMeasure, type UsagePoint, usageMeasures, usagePoints } from "./monitoring-app.utils";

const REFUSED_SERIES = [
    { key: "rateLimitedPerSecond", label: "Rate limited (429)", color: "var(--chart-1)" },
    { key: "blockedPerSecond", label: "Address not allowed (403)", color: "var(--chart-2)" },
] as const;

/**
 * The App's usage over the range picked here, summed over its Replicas, as the design's panel draws it: one row of
 * tiles with the value now, and the chart of the tile picked under them. Refused requests and Cloudflare's view
 * follow as sections of their own.
 */
export default function MonitoringTab({ app }: { app: AppExtendedModel }) {
    const [range, setRange] = useState<MetricRange>("1h");
    const [measure, setMeasure] = useState("cpu");
    return <AppUsage key={range} app={app} range={range} onRange={setRange} measure={measure} onMeasure={setMeasure} />;
}

type Shared = { range: MetricRange; now: number; points: UsagePoint[] | undefined; markers: MetricMarker[] };

function AppUsage({
    app,
    range,
    onRange,
    measure,
    onMeasure,
}: {
    app: AppExtendedModel;
    range: MetricRange;
    onRange: (range: MetricRange) => void;
    measure: string;
    onMeasure: (id: string) => void;
}) {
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
    const points = series && usagePoints(series.points, app);
    const shared: Shared = { range, now, points, markers: series?.markers ?? [] };
    const measures = usageMeasures(app, points, series?.alertLevels);
    const picked = measures.find(({ id }) => id === measure) ?? measures[0];
    return (
        <>
            <section className="sp-section" aria-labelledby="app-usage-title">
                <div className="sp-heading">
                    <h3 id="app-usage-title">Usage</h3>
                    <HelpHint label="About usage">
                        Every Replica together. A dot above the chart marks a Deployment.
                    </HelpHint>
                    <span className="actions">
                        <MetricRangePicker value={range} onChange={onRange} className="sm" />
                    </span>
                </div>
                <RefreshNote stale={stale} />
                <UsageTiles measures={measures} picked={picked.id} loading={!points} onPick={onMeasure} />
                <UsageChart shared={shared} measure={picked} />
            </section>
            {app.appType === "APP" && (
                <>
                    <RefusedChart shared={shared} app={app} />
                    <CloudflareTrafficCard appId={app.id} range={range} />
                </>
            )}
        </>
    );
}

/** The strip of measures in one row; the tile picked is the chart under it. Two a row on a phone. */
function UsageTiles({
    measures,
    picked,
    loading,
    onPick,
}: {
    measures: UsageMeasure[];
    picked: string;
    loading: boolean;
    onPick: (id: string) => void;
}) {
    return (
        <div className="stats usage mb-3" data-columns={measures.length}>
            {measures.map(({ id, label, value, unit, context }) => (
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
                        {value === undefined ? (
                            loading ? (
                                <Skeleton className="h-6 w-16" />
                            ) : (
                                "—"
                            )
                        ) : (
                            <>
                                {value}
                                {unit && <small>{unit}</small>}
                            </>
                        )}
                    </span>
                    {context && <span className="stat-ctx">{context}</span>}
                </button>
            ))}
        </div>
    );
}

/** The picked measure over the range, then what its marks mean. */
function UsageChart({ shared, measure }: { shared: Shared; measure: UsageMeasure }) {
    const { id, label, value, unit, context, ...chart } = measure;
    const markers = shared.markers.length > 0;
    return (
        <section id="app-usage-chart" aria-label={`${label} chart`} data-measure={id}>
            <MetricChartBody {...shared} {...chart} />
            {(markers || chart.threshold) && (
                <div className="legend sp-legend">
                    <ChartMarksLegend markers={markers} threshold={chart.threshold?.label} />
                </div>
            )}
        </section>
    );
}

function sumOf(points: AppMetricPoint[], pick: (point: AppMetricPoint) => number | null) {
    return points.reduce((total, point) => total + (pick(point) ?? 0), 0);
}

/** The seconds one point covers, from the distance between the first two; a minute for a single point. */
function pointSeconds(points: AppMetricPoint[]) {
    return points.length > 1 ? (points[1].at - points[0].at) / 1000 : 60;
}

/**
 * Requests the App's traffic protection answered itself, which the Requests chart leaves out: they never reached the
 * App. Shown while traffic protection is on, or when the range still has some from before it was turned off.
 */
function RefusedChart({ shared, app }: { shared: Shared; app: AppExtendedModel }) {
    const [, openTab] = useTabNavigation();
    const { points } = shared;
    const totals = REFUSED_SERIES.map((series) => ({
        ...series,
        total: points
            ? formatNumber(Math.round(sumOf(points, (point) => point[series.key]) * pointSeconds(points)))
            : undefined,
    }));
    const refused = points ? totals.some(({ total }) => total !== "0") : false;
    const on = app.rateLimit !== "OFF" || app.allowedAddresses.length > 0;
    if (!on && !refused) return null;
    return (
        <section className="sp-section" aria-labelledby="app-refused-title">
            <div className="sp-heading">
                <h3 id="app-refused-title">Refused requests</h3>
                <HelpHint label="About refused requests">
                    Turned away by traffic protection before they reached the App, so the Requests chart leaves them
                    out.
                </HelpHint>
                <span className="actions">
                    <Button variant="ghost" size="xs" onClick={() => openTab("settings", "access")}>
                        Traffic protection
                    </Button>
                </span>
            </div>
            <MetricChartBody
                {...shared}
                series={[...REFUSED_SERIES]}
                format={formatPerSecond}
                height={120}
                emptyText="No requests measured yet."
            />
            <div className="legend sp-legend">
                {points ? <MetricLegend series={totals} /> : <Skeleton className="h-4 w-48" />}
            </div>
        </section>
    );
}

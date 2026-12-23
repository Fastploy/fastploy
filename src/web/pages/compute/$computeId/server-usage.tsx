import { formatByteRate, formatPercent } from "@/shared/format/number";
import type { ComputeServerModel } from "@/shared/model/compute-management.model";
import type { ServerMetricPoint } from "@/shared/model/metrics.model";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { MetricChartBody, MetricLegend } from "@/web/components/custom/metric-chart-card";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useServerMetricSeries } from "@/web/lib/hooks/use-metric-series";
import { useUsageThresholds } from "@/web/lib/hooks/use-usage-thresholds";
import { pointShare } from "@/web/pages/monitoring/monitoring.utils";
import { networkRows } from "@/web/pages/monitoring/monitoring-lines.utils";
import { amountOf, MEASURE_NAMES, type Measure, type ServerView } from "../compute-view.utils";

/** The Server sheet's charts span a day, as the design's do (compute-detail.html `#s-usage`). */
const RANGE = "24h";
/** Each chart's height with its time axis. */
const CHART_HEIGHT = 92;

const SHARES: { measure: Measure; color: string }[] = [
    { measure: "cpu", color: "var(--chart-1)" },
    { measure: "memory", color: "var(--chart-4)" },
    { measure: "disk", color: "var(--chart-3)" },
];

const NETWORK_SERIES = [
    { key: "out", label: "Out", color: "var(--chart-2)" },
    { key: "in", label: "In", color: "var(--chart-1)" },
];

/** A point's share of one measure, as the chart's one line. */
const shareRows = (points: ServerMetricPoint[], measure: Measure) =>
    points.map((point) => ({ at: point.at, value: pointShare(point, measure) }));

/**
 * One Server's CPU, memory, disk and network over the last day, each with its share now and its Usage Alert level
 * as a dashed line when that rule is on.
 */
export function ServerUsage({
    computeId,
    server,
    view,
}: {
    computeId: string;
    server: ComputeServerModel;
    view: ServerView;
}) {
    const { series, now, failed, retry } = useServerMetricSeries(RANGE, computeId, server.name);
    const thresholds = useUsageThresholds();
    const points = series?.points;
    const latest = points?.at(-1);
    if (failed) return <ErrorBlock presentation={presentFailure(failed.error, { thing: "Usage" })} onRetry={retry} />;
    return (
        <div className="cp-usage-charts">
            {SHARES.map(({ measure, color }) => {
                const level = thresholds[measure];
                return (
                    <div key={measure}>
                        <div className="u-top">
                            <span>{MEASURE_NAMES[measure]}</span>
                            {view[measure] !== undefined && <b>{view[measure]}%</b>}
                            {measure !== "cpu" && amountOf(server, measure)}
                        </div>
                        <MetricChartBody
                            range={RANGE}
                            now={now}
                            points={points && shareRows(points, measure)}
                            series={[{ key: "value", label: MEASURE_NAMES[measure], color }]}
                            format={formatPercent}
                            maxValue={100}
                            threshold={level === undefined ? undefined : { value: level, label: `Alert at ${level}%` }}
                            height={CHART_HEIGHT}
                        />
                    </div>
                );
            })}
            <div>
                <div className="u-top">
                    <span>Network</span>
                    <span className="legend">
                        <MetricLegend
                            series={NETWORK_SERIES.map((line) => ({
                                ...line,
                                total: latest
                                    ? formatByteRate(
                                          line.key === "out"
                                              ? latest.networkOutBytesPerSecond
                                              : latest.networkInBytesPerSecond,
                                      )
                                    : undefined,
                            }))}
                        />
                    </span>
                </div>
                <MetricChartBody
                    range={RANGE}
                    now={now}
                    points={points && networkRows(points)}
                    series={NETWORK_SERIES}
                    format={formatByteRate}
                    bytes
                    height={CHART_HEIGHT}
                />
            </div>
        </div>
    );
}

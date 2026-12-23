import { lazy, type ReactNode, Suspense } from "react";
import { METRIC_RANGE_KEYS, METRIC_RANGES, type MetricRange } from "@/shared/model/metrics.model";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Skeleton } from "@/web/components/ui/skeleton";
import { type ChartPoint, hasValue, rangeWindow } from "@/web/lib/utils/metric-chart.utils";
import { cn } from "@/web/lib/utils/utils";
import type { MetricChartProps } from "./metric-chart";

// Recharts loads with the first chart on screen, not with the page.
const MetricChart = lazy(() => import("./metric-chart"));

export function MetricRangePicker({
    value,
    onChange,
    className,
}: {
    value: MetricRange;
    onChange: (range: MetricRange) => void;
    className?: string;
}) {
    return (
        <SegmentedControl
            aria-label="Chart range"
            className={className}
            value={value}
            onValueChange={(range) => onChange(range as MetricRange)}
        >
            {METRIC_RANGE_KEYS.map((range) => (
                <SegmentedControlItem key={range} value={range}>
                    {METRIC_RANGES[range].label}
                </SegmentedControlItem>
            ))}
        </SegmentedControl>
    );
}

type MetricChartBodyProps = Omit<MetricChartProps, "points" | "domain" | "stepMs"> & {
    range: MetricRange;
    /** Another range is on its way: the chart dims and stays until it is in. */
    loading?: boolean;
    /** Where the time axis ends: when the points were loaded. */
    now: number;
    points: ChartPoint[] | undefined;
    /** Shown instead of the chart when there is nothing to draw, such as an App that serves no web traffic. */
    emptyText?: string;
};

type MetricChartCardProps = MetricChartBodyProps & {
    title: string;
    /** The latest value, large, and a line under it. */
    headline?: ReactNode;
    detail?: ReactNode;
};

/**
 * One measure over time as a section of the App panel: its title with the total beside it, the chart, then a legend
 * when it draws several series and a line of detail under it.
 */
export function MetricChartCard({ title, headline, detail, ...body }: MetricChartCardProps) {
    return (
        <section className="sp-section min-w-0" aria-label={title}>
            <div className="sp-heading">
                <h3>{title}</h3>
                <span className="muted tabular-nums">
                    {body.points ? (headline ?? "—") : <Skeleton className="h-4 w-20" />}
                </span>
            </div>
            <MetricChartBody {...body} />
            {body.series.length > 1 && (
                <div className="legend sp-legend">
                    <MetricLegend series={body.series} />
                </div>
            )}
            {detail && <p className="mt-2 text-xs tabular-nums text-muted-foreground">{detail}</p>}
        </section>
    );
}

/** The chart alone: a placeholder while it loads, and a line saying so when the range holds no reading to draw. */
export function MetricChartBody({
    range,
    loading = false,
    now,
    points,
    emptyText = "No data for this range yet. Charts fill in a minute after Fastploy starts recording.",
    ...chart
}: MetricChartBodyProps) {
    const height = chart.height ?? 150;
    if (points === undefined) return <Skeleton className="w-full" style={{ height }} />;
    return (
        <div aria-busy={loading} className={cn("transition-opacity duration-fast", loading && "opacity-60")}>
            {hasValue(points, chart.series) ? (
                <Suspense fallback={<Skeleton className="w-full" style={{ height }} />}>
                    <MetricChart points={points} {...rangeWindow(range, now)} {...chart} />
                </Suspense>
            ) : (
                <p
                    className="flex items-center justify-center px-6 text-center text-copy-13 text-muted-foreground"
                    style={{ height }}
                >
                    {emptyText}
                </p>
            )}
        </div>
    );
}

/** Each series' colour and name, with its total when it has one, for a chart that draws several. */
export function MetricLegend({ series }: { series: (MetricChartProps["series"][number] & { total?: string })[] }) {
    return series.map(({ key, label, color, total }) => (
        <span key={key}>
            <i style={{ backgroundColor: color }} aria-hidden="true" />
            {label}
            {total !== undefined && <b className="lg-total">{total}</b>}
        </span>
    ));
}

/** What a chart's marks mean: its Deployments' dots by result, and the dashed Alert level. */
export function ChartMarksLegend({ markers, threshold }: { markers: boolean; threshold?: string }) {
    return (
        <>
            {markers && (
                <span className="lg-marks">
                    <span>Deployments</span>
                    {[
                        { label: "Succeeded", color: "var(--ink-3)" },
                        { label: "Failed", color: "var(--danger)" },
                        { label: "Deploying", color: "var(--warn)" },
                    ].map(({ label, color }) => (
                        <span key={label}>
                            <i className="mk" style={{ backgroundColor: color }} aria-hidden="true" />
                            {label}
                        </span>
                    ))}
                </span>
            )}
            {threshold && (
                <span>
                    <i className="thr" aria-hidden="true" />
                    {threshold}
                </span>
            )}
        </>
    );
}

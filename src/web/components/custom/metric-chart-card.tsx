import { lazy, type ReactNode, Suspense } from "react";
import { METRIC_RANGE_KEYS, METRIC_RANGES, type MetricRange } from "@/shared/model/metrics.model";
import { Card, CardContent, CardTitle } from "@/web/components/ui/card";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Skeleton } from "@/web/components/ui/skeleton";
import { type ChartPoint, rangeWindow } from "@/web/lib/utils/metric-chart.utils";
import type { MetricChartProps } from "./metric-chart";

// Recharts loads with the first chart on screen, not with the page.
const MetricChart = lazy(() => import("./metric-chart"));

export function MetricRangePicker({ value, onChange }: { value: MetricRange; onChange: (range: MetricRange) => void }) {
    return (
        <SegmentedControl
            aria-label="Chart range"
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

type MetricChartCardProps = Omit<MetricChartProps, "points" | "domain" | "stepMs"> & {
    title: string;
    range: MetricRange;
    /** Where the time axis ends: when the points were loaded. */
    now: number;
    points: ChartPoint[] | undefined;
    /** The latest value, large, and a line under it. */
    headline?: ReactNode;
    detail?: ReactNode;
    /** Shown instead of the chart when there is nothing to draw, such as an App that serves no web traffic. */
    emptyText?: string;
};

/** One measure over time: its title, the value now, a legend when it draws several series, and the chart. */
export function MetricChartCard({
    title,
    range,
    now,
    points,
    headline,
    detail,
    emptyText = "No data for this range yet. Charts fill in a minute after Fastploy starts recording.",
    series,
    ...chart
}: MetricChartCardProps) {
    return (
        <Card className="min-w-0">
            <CardContent className="space-y-3 pt-6">
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                    <div className="min-w-0 space-y-1">
                        <CardTitle variant="muted">{title}</CardTitle>
                        <div className="text-heading-20 tabular-nums">
                            {points ? (headline ?? "—") : <Skeleton className="h-6 w-20" />}
                        </div>
                        {detail && <p className="text-copy-13 tabular-nums text-muted-foreground">{detail}</p>}
                    </div>
                    {series.length > 1 && <Legend series={series} />}
                </div>
                {points === undefined && <Skeleton className="h-44 w-full" />}
                {points?.length === 0 && (
                    <p className="flex h-44 items-center justify-center px-6 text-center text-copy-13 text-muted-foreground">
                        {emptyText}
                    </p>
                )}
                {points && points.length > 0 && (
                    <Suspense fallback={<Skeleton className="h-44 w-full" />}>
                        <MetricChart points={points} series={series} {...rangeWindow(range, now)} {...chart} />
                    </Suspense>
                )}
            </CardContent>
        </Card>
    );
}

function Legend({ series }: { series: MetricChartProps["series"] }) {
    return (
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-copy-13 text-muted-foreground">
            {series.map(({ key, label, color }) => (
                <li key={key} className="flex items-center gap-2">
                    <span className="h-0.5 w-3 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
                    {label}
                </li>
            ))}
        </ul>
    );
}

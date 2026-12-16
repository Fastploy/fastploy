import { memo } from "react";
// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- only monitoring-board.tsx imports this module, and it loads it with React.lazy, so recharts ships as an on-demand chunk
import { CartesianGrid, Line, LineChart, ReferenceLine, Tooltip, XAxis, YAxis } from "recharts";
import { formatChartTime } from "@/shared/format/date";
import { MetricTooltip } from "@/web/components/custom/metric-chart";
import { ChartContainer } from "@/web/components/ui/chart";
import { useTimeZoneSetting } from "@/web/lib/hooks/use-date-format";
import {
    type ChartPoint,
    highestValue,
    niceCeiling,
    timeTicks,
    valueAxisWidth,
    valueTicks,
    withGaps,
} from "@/web/lib/utils/metric-chart.utils";

export type MonitoringChartSeries = { key: string; label: string; color: string };

export type MonitoringChartProps = {
    rows: ChartPoint[];
    series: MonitoringChartSeries[];
    format: (value: number) => string;
    domain: [number, number];
    stepMs: number;
    /** 100 for shares; otherwise a round number above the data. */
    maxValue?: number;
    bytes?: boolean;
    /** The Organization's usage Alert level for the measure, a dashed line the lines cross on their way up. */
    threshold?: { value: number; label: string };
    /**
     * Whether a line runs across rows that lack it: each Server's line is cut into stretches at its gaps
     * (`lineRows`), so a line joins its own points even where another Server sampled at a different moment.
     */
    joined?: boolean;
};

/**
 * One measure over the range, a thin line per Server (or Out and In for the network), on the quiet grid the design
 * draws (monitoring.html `#main-chart`): no wash under the lines, so four of them stay readable together.
 */
function MonitoringChart({
    rows,
    series,
    format,
    domain,
    stepMs,
    maxValue,
    bytes = false,
    threshold,
    joined = false,
}: MonitoringChartProps) {
    const { timeZone } = useTimeZoneSetting();
    const span = domain[1] - domain[0];
    const top =
        maxValue ??
        niceCeiling(Math.max(highestValue(rows, series, "area") * 1.05, bytes ? 1024 : 0), bytes ? 1024 : 10);
    const ticks = valueTicks(top);
    return (
        <ChartContainer config={{}} className="monitoring-chart aspect-auto w-full">
            <LineChart data={withGaps(rows, stepMs)} margin={{ top: 8, right: 4, bottom: 0, left: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--line)" />
                <XAxis
                    dataKey="at"
                    type="number"
                    scale="time"
                    domain={domain}
                    ticks={timeTicks(domain, timeZone, 5)}
                    tickFormatter={(value: number) => formatChartTime(value, span, timeZone)}
                    tickLine={false}
                    axisLine={false}
                    minTickGap={24}
                    tickMargin={8}
                />
                <YAxis
                    width={valueAxisWidth(ticks.map(format))}
                    tickFormatter={format}
                    tickLine={false}
                    axisLine={false}
                    ticks={ticks}
                    domain={[0, top]}
                />
                <Tooltip
                    cursor={{ stroke: "var(--ink-3)", strokeWidth: 1 }}
                    isAnimationActive={false}
                    content={<MetricTooltip format={format} series={series} markers={[]} stepMs={stepMs} />}
                />
                {threshold && (
                    <ReferenceLine
                        y={threshold.value}
                        stroke="var(--ink-3)"
                        strokeDasharray="5 4"
                        strokeOpacity={0.6}
                        ifOverflow="hidden"
                        label={{
                            value: threshold.label,
                            position: "insideTopLeft",
                            fill: "var(--ink-3)",
                            className: "threshold-label",
                        }}
                    />
                )}
                {series.map(({ key, color }) => (
                    <Line
                        key={key}
                        dataKey={key}
                        type="linear"
                        stroke={color}
                        strokeWidth={1.5}
                        dot={false}
                        activeDot={{ r: 3, strokeWidth: 2, stroke: "var(--surface)" }}
                        connectNulls={joined}
                        isAnimationActive={false}
                    />
                ))}
            </LineChart>
        </ChartContainer>
    );
}

/** Drawn again only when its rows, lines or level change, not on every refresh of the page around it. */
export default memo(MonitoringChart);

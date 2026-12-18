import { memo } from "react";
// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- only monitoring-board.tsx imports this module, and it loads it with React.lazy, so recharts ships as an on-demand chunk
import { CartesianGrid, Line, LineChart, ReferenceLine, Tooltip, XAxis, YAxis } from "recharts";
import { formatChartTime } from "@/shared/format/date";
import type { MetricMarker } from "@/shared/model/metrics.model";
import {
    LoneDot,
    MarkerDot,
    MetricTooltip,
    ThresholdLabel,
    TimeTick,
    ValueTick,
} from "@/web/components/custom/metric-chart";
import { ChartContainer } from "@/web/components/ui/chart";
import { useTimeZoneSetting } from "@/web/lib/hooks/use-date-format";
import {
    axisTop,
    type ChartPoint,
    edgeTicks,
    GUTTER,
    highestValue,
    lonePoints,
    MARKER_COLOR,
    PAD_BOTTOM,
    THRESHOLD_ROOM,
    valueAxisWidth,
    valueTicks,
    withGaps,
} from "@/web/lib/utils/metric-chart.utils";

export type MonitoringChartSeries = { key: string; label: string; color: string };

/** One empty list, so a chart without Deployments keeps the same props between renders. */
const NO_MARKERS: MetricMarker[] = [];

export type MonitoringChartProps = {
    rows: ChartPoint[];
    series: MonitoringChartSeries[];
    format: (value: number) => string;
    domain: [number, number];
    stepMs: number;
    /** 100 for shares, while the data or the Alert level comes near it (`axisTop`); otherwise a round number above. */
    maxValue?: number;
    bytes?: boolean;
    /** The Organization's usage Alert level for the measure, a dashed line the lines cross on their way up. */
    threshold?: { value: number; label: string };
    /**
     * Whether a line runs across rows that lack it: each Server's line is cut into stretches at its gaps
     * (`lineRows`), so a line joins its own points even where another Server sampled at a different moment.
     */
    joined?: boolean;
    /** The Deployments in the range, each a dotted upright with its dot on top, coloured by how it ended. */
    markers?: MetricMarker[];
};

/**
 * One measure over the range, a thin line per Server (or Out and In for the network), on the quiet grid the design
 * draws (monitoring.html `#main-chart`): no wash under the lines, so four of them stay readable together. Its axes
 * are the App charts' (MetricChart): value labels flush left in the same gutter, five times from edge to edge.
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
    markers = NO_MARKERS,
}: MonitoringChartProps) {
    const { timeZone } = useTimeZoneSetting();
    const span = domain[1] - domain[0];
    const data = withGaps(rows, stepMs);
    // The axis reaches the Alert level, with room for its label, as the App charts' does (MetricChart): the legend
    // names the level, so the plot always draws its line, also over a range whose usage stays low.
    const highest = highestValue(rows, series, "area");
    const top = axisTop(threshold ? Math.max(highest, threshold.value * THRESHOLD_ROOM) : highest, {
        top: maxValue,
        floor: bytes ? 1024 : maxValue === undefined ? 0 : 1,
        base: bytes ? 1024 : 10,
    });
    const ticks = valueTicks(top);
    return (
        <ChartContainer config={{}} className="monitoring-chart aspect-auto w-full">
            <LineChart data={data} margin={{ top: 10, right: 0, bottom: 0, left: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--chart-grid)" horizontalValues={ticks} />
                <XAxis
                    dataKey="at"
                    type="number"
                    scale="time"
                    domain={domain}
                    ticks={edgeTicks(domain)}
                    interval={0}
                    height={PAD_BOTTOM}
                    tick={<TimeTick label={(value) => formatChartTime(value, span, timeZone)} />}
                    tickLine={false}
                    axisLine={false}
                />
                <YAxis
                    width={Math.max(GUTTER, valueAxisWidth(ticks.map(format)))}
                    tick={<ValueTick format={format} />}
                    tickLine={false}
                    axisLine={false}
                    ticks={ticks}
                    domain={[0, top]}
                />
                <Tooltip
                    cursor={{ stroke: "var(--ink-3)", strokeWidth: 1 }}
                    isAnimationActive={false}
                    content={
                        <MetricTooltip
                            format={format}
                            series={series}
                            markers={markers}
                            stepMs={stepMs}
                            threshold={threshold}
                        />
                    }
                />
                {threshold && (
                    <ReferenceLine
                        y={threshold.value}
                        stroke="var(--ink-3)"
                        strokeDasharray="5 4"
                        strokeOpacity={0.6}
                        ifOverflow="hidden"
                        label={<ThresholdLabel value={threshold.label} />}
                    />
                )}
                {markers.map((marker) => (
                    <ReferenceLine
                        key={`marker-${marker.at}`}
                        x={marker.at}
                        stroke="var(--ink-4)"
                        strokeDasharray="2 3"
                        ifOverflow="hidden"
                        label={<MarkerDot color={MARKER_COLOR[marker.result]} />}
                    />
                ))}
                {series.map(({ key, color }) => (
                    <Line
                        key={key}
                        dataKey={key}
                        type="linear"
                        stroke={color}
                        strokeWidth={1.5}
                        dot={<LoneDot lone={lonePoints(data, key, joined)} color={color} />}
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

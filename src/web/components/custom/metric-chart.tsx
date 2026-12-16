// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- metric-chart-card.tsx loads this module with React.lazy, and the only other importer, pages/monitoring/monitoring-chart.tsx, is itself lazy, so recharts ships as an on-demand chunk
import { Area, AreaChart, Bar, BarChart, CartesianGrid, ReferenceLine, Tooltip, XAxis, YAxis } from "recharts";
import { formatChartTime, formatTooltipTime } from "@/shared/format/date";
import type { MetricMarker } from "@/shared/model/metrics.model";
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

type ChartSeries = { key: string; label: string; color: string };

export type MetricChartProps = {
    points: ChartPoint[];
    series: ChartSeries[];
    format: (value: number) => string;
    /** The time span drawn, oldest first, in epoch ms. */
    domain: [number, number];
    /** How far apart stored points are; a longer silence is drawn as a gap, not a line across it. */
    stepMs: number;
    /** Stacked columns per interval, such as requests by status; otherwise one line with a wash per series. */
    kind?: "area" | "stacked-bar";
    /** Steps for counts that change at once, such as Replicas; smooth lines otherwise. */
    curve?: "monotone" | "stepAfter";
    /** Values are bytes, so the axis rounds to steps of KB, MB and GB rather than tens. */
    bytes?: boolean;
    /** The top of the value axis, such as 100 for a percentage; otherwise a round number above the data. */
    maxValue?: number;
    /** A horizontal line, such as the App's memory limit. */
    limit?: { value: number; label: string };
    markers?: MetricMarker[];
};

/** What hovering a point shows: its time, each series' value, and the Deployments that started then. */
export function MetricTooltip({
    active,
    label,
    payload,
    format,
    series,
    markers,
    stepMs,
}: {
    active?: boolean;
    label?: number;
    payload?: { dataKey?: unknown; value?: unknown }[];
    format: (value: number) => string;
    series: ChartSeries[];
    markers: MetricMarker[];
    stepMs: number;
}) {
    const { timeZone } = useTimeZoneSetting();
    if (!active || label === undefined || !payload?.length) return null;
    const events = markers.filter(({ at }) => at >= label && at < label + stepMs);
    return (
        <div className="grid min-w-40 gap-2 rounded-lg border bg-popover px-3 py-2 text-xs shadow-lg">
            <p className="text-muted-foreground">{formatTooltipTime(label, timeZone)}</p>
            {series.map(({ key, label: name, color }) => {
                const value = payload.find((item) => item.dataKey === key)?.value;
                if (typeof value !== "number") return null;
                return (
                    <div key={key} className="flex items-center gap-2">
                        <span
                            className="h-0.5 w-3 rounded-full"
                            style={{ backgroundColor: color }}
                            aria-hidden="true"
                        />
                        <span className="text-muted-foreground">{name}</span>
                        <span className="ml-auto pl-3 tabular-nums text-foreground">{format(value)}</span>
                    </div>
                );
            })}
            {events.map((event) => (
                <p key={event.at} className={event.failed ? "text-danger" : "text-foreground"}>
                    {event.label}
                    {event.failed ? ", failed" : ""}
                </p>
            ))}
        </div>
    );
}

/**
 * Usage over time: thin lines with a light wash, or stacked columns, on a quiet grid. Hovering shows the time,
 * every series' value and any Deployment that started in that interval.
 */
export default function MetricChart({
    points,
    series,
    format,
    domain,
    stepMs,
    kind = "area",
    curve = "monotone",
    bytes = false,
    maxValue,
    limit,
    markers = [],
}: MetricChartProps) {
    const { timeZone } = useTimeZoneSetting();
    const rows = withGaps(points, stepMs);
    const span = domain[1] - domain[0];
    // A byte axis reaches 1 KB at least: below that, every tick would read "0 B".
    const top =
        maxValue ??
        niceCeiling(
            Math.max(highestValue(points, series, kind) * 1.05, limit?.value ?? 0, bytes ? 1024 : 0),
            bytes ? 1024 : 10,
        );
    const ticks = valueTicks(top);
    const axes = [
        <CartesianGrid key="grid" vertical={false} stroke="var(--border)" />,
        <XAxis
            key="x"
            dataKey="at"
            type="number"
            scale="time"
            domain={domain}
            ticks={timeTicks(domain, timeZone)}
            tickFormatter={(value: number) => formatChartTime(value, span, timeZone)}
            tickLine={false}
            axisLine={false}
            minTickGap={24}
            tickMargin={8}
        />,
        <YAxis
            key="y"
            width={valueAxisWidth(ticks.map(format))}
            tickFormatter={format}
            tickLine={false}
            axisLine={false}
            ticks={ticks}
            domain={[0, top]}
        />,
        <Tooltip
            key="tooltip"
            cursor={{ stroke: "var(--muted-foreground)", strokeWidth: 1 }}
            isAnimationActive={false}
            content={<MetricTooltip format={format} series={series} markers={markers} stepMs={stepMs} />}
        />,
        ...markers.map((marker) => (
            <ReferenceLine
                key={`marker-${marker.at}`}
                x={marker.at}
                stroke={marker.failed ? "var(--danger)" : "var(--muted-foreground)"}
                strokeOpacity={0.6}
                ifOverflow="hidden"
            />
        )),
        limit && (
            <ReferenceLine
                key="limit"
                y={limit.value}
                stroke="var(--warning)"
                strokeOpacity={0.8}
                label={{
                    value: limit.label,
                    position: "insideTopRight",
                    fill: "var(--muted-foreground)",
                    fontSize: 12,
                }}
            />
        ),
    ];
    return (
        <ChartContainer config={{}} className="aspect-auto h-44 w-full">
            {kind === "stacked-bar" ? (
                <BarChart data={rows} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap={2}>
                    {axes}
                    {series.map(({ key, color }, index) => (
                        <Bar
                            key={key}
                            dataKey={key}
                            stackId="stack"
                            fill={color}
                            maxBarSize={24}
                            radius={index === series.length - 1 ? [4, 4, 0, 0] : 0}
                            isAnimationActive={false}
                        />
                    ))}
                </BarChart>
            ) : (
                <AreaChart data={rows} margin={{ top: 8, right: 4, bottom: 0, left: 0 }}>
                    {axes}
                    {series.map(({ key, color }) => (
                        <Area
                            key={key}
                            dataKey={key}
                            type={curve}
                            stroke={color}
                            strokeWidth={2}
                            fill={color}
                            fillOpacity={0.1}
                            dot={false}
                            activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--card)" }}
                            connectNulls={false}
                            isAnimationActive={false}
                        />
                    ))}
                </AreaChart>
            )}
        </ChartContainer>
    );
}

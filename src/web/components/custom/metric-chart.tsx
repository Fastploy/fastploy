import { type ComponentProps, useId } from "react";
// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- metric-chart-card.tsx loads this module with React.lazy, and the only other importer, pages/monitoring/monitoring-chart.tsx, is itself lazy, so recharts ships as an on-demand chunk
import {
    Area,
    AreaChart,
    Bar,
    BarChart,
    CartesianGrid,
    ReferenceLine,
    ResponsiveContainer,
    Tooltip,
    usePlotArea,
    XAxis,
    YAxis,
} from "recharts";
import { formatChartTime, formatTooltipTime } from "@/shared/format/date";
import type { MetricMarker } from "@/shared/model/metrics.model";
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
import { cn } from "@/web/lib/utils/utils";

export type ChartSeries = { key: string; label: string; color: string };

/** An enabled usage Alert rule's level, such as "Alert at 90%". */
export type Threshold = { value: number; label: string };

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
    /** The top of the value axis, such as 100 for a share; otherwise a round number above the data (`axisTop`). */
    maxValue?: number;
    /** A faint dashed line at the level; the part of a line at or past it takes the warn colour. */
    threshold?: Threshold;
    markers?: MetricMarker[];
    /** The chart's height in px, its time axis included: 150 in the App panel, 120 for a secondary chart. */
    height?: number;
};

/** Room above the plot for the top value label; PAD_BOTTOM holds the time labels under it. */
const PAD_TOP = 10;

export const CHART_MARGIN = { top: PAD_TOP, right: 0, bottom: 0, left: 0 };

const MARKER_RESULT: Record<MetricMarker["result"], string> = {
    succeeded: "Succeeded",
    failed: "Failed",
    deploying: "Deploying",
};

/** The box a chart fills. Its rules reach the marks Recharts draws itself, which take no class names. */
export function ChartFrame({
    className,
    children,
    ...props
}: Omit<ComponentProps<"div">, "children"> & Pick<ComponentProps<typeof ResponsiveContainer>, "children">) {
    return (
        <div
            className={cn(
                "flex w-full justify-center text-xs [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-layer]:outline-none [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-muted [&_.recharts-surface]:outline-none",
                className,
            )}
            {...props}
        >
            <ResponsiveContainer>{children}</ResponsiveContainer>
        </div>
    );
}

/**
 * What hovering a point shows, on glass: its time, each series' value from the highest, that a value is past the
 * Alert level, and the Deployments that started in the interval.
 */
export function MetricTooltip({
    active,
    label,
    payload,
    format,
    series,
    markers,
    stepMs,
    threshold,
}: {
    active?: boolean;
    label?: number;
    payload?: { dataKey?: unknown; value?: unknown }[];
    format: (value: number) => string;
    series: ChartSeries[];
    markers: MetricMarker[];
    stepMs: number;
    threshold?: Threshold;
}) {
    const { timeZone } = useTimeZoneSetting();
    if (!active || label === undefined || !payload?.length) return null;
    const events = markers.filter(({ at }) => at >= label && at < label + stepMs);
    const rows = series
        .map((entry) => ({ ...entry, value: payload.find((item) => item.dataKey === entry.key)?.value }))
        .filter((row): row is ChartSeries & { value: number } => typeof row.value === "number")
        .sort((a, b) => b.value - a.value);
    const past = threshold && rows.some(({ value }) => value >= threshold.value);
    return (
        <div className="chart-tip">
            <p className="ct-time">{formatTooltipTime(label, timeZone)}</p>
            {rows.map(({ key, label: name, color, value }) => (
                <div key={key} className="ct-row">
                    <i style={{ backgroundColor: color }} aria-hidden="true" />
                    <span>{name}</span>
                    <b>{format(value)}</b>
                </div>
            ))}
            {past && <p className="ct-note warn-text">Past the rule: {threshold.label.replace(/^Alert at /, "")}</p>}
            {events.map((event) => (
                <div key={event.at} className="ct-extra">
                    <span className="dot" style={{ backgroundColor: MARKER_COLOR[event.result] }} aria-hidden="true" />
                    <div>
                        <b>{event.label}</b>
                        <span>{MARKER_RESULT[event.result]}</span>
                    </div>
                </div>
            ))}
        </div>
    );
}

/**
 * A dot at each of a series' points that no line reaches (`lonePoints`), such as the first reading of a range; Recharts
 * renders it at every point with the point's place and index, and it draws only at those.
 */
export function LoneDot({
    lone,
    color,
    index,
    cx,
    cy,
}: {
    lone: Set<number>;
    color: string;
    index?: number;
    cx?: number;
    cy?: number;
}) {
    if (index === undefined || !lone.has(index) || cx === undefined || cy === undefined) return null;
    return <circle cx={cx} cy={cy} r={2.5} fill={color} />;
}

/** A value label flush with the chart's left edge, where the heading above starts. */
function ValueTick({ y, payload, format }: { y?: number; payload?: { value: number }; format: (v: number) => string }) {
    if (y === undefined || !payload) return null;
    return (
        <text x={0} y={y} dy={3.5} className="chart-axis">
            {format(payload.value)}
        </text>
    );
}

/** A time label; the first and last sit flush with the plot's edges rather than hanging over them. */
function TimeTick({
    x,
    y,
    index,
    visibleTicksCount,
    payload,
    label,
}: {
    x?: number;
    y?: number;
    index?: number;
    visibleTicksCount?: number;
    payload?: { value: number };
    label: (value: number) => string;
}) {
    if (x === undefined || y === undefined || !payload) return null;
    const anchor = index === 0 ? "start" : index === (visibleTicksCount ?? 0) - 1 ? "end" : "middle";
    return (
        <text x={x} y={y} dy={10} textAnchor={anchor} className="chart-axis">
            {label(payload.value)}
        </text>
    );
}

/** The level's name, just above its line at the plot's left. */
function ThresholdLabel({ viewBox, value }: { viewBox?: { x?: number; y?: number }; value: string }) {
    if (viewBox?.x === undefined || viewBox.y === undefined) return null;
    return (
        <text x={viewBox.x + 4} y={viewBox.y - 5} className="chart-axis">
            {value}
        </text>
    );
}

/** A Deployment's dot, on top of its dashed line. */
function MarkerDot({ viewBox, color }: { viewBox?: { x?: number; y?: number }; color: string }) {
    if (viewBox?.x === undefined || viewBox.y === undefined) return null;
    return <circle cx={viewBox.x} cy={viewBox.y} r={3.5} fill={color} stroke="var(--surface)" strokeWidth={1.5} />;
}

/**
 * A stroke that turns the warn colour at and past the level: a hard stop at the level's height across the plot, so
 * only the part of a line beyond it changes.
 */
function OverStroke({ id, color, share }: { id: string; color: string; share: number }) {
    const plot = usePlotArea();
    if (!plot) return null;
    const offset = Math.min(1, Math.max(0, 1 - share));
    return (
        <defs>
            <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={0} x2={0} y1={plot.y} y2={plot.y + plot.height}>
                <stop offset={offset} style={{ stopColor: "var(--warn)" }} />
                <stop offset={offset} style={{ stopColor: color }} />
            </linearGradient>
        </defs>
    );
}

type AxesOptions = Pick<MetricChartProps, "format" | "domain" | "series" | "markers" | "stepMs" | "threshold"> & {
    ticks: number[];
    top: number;
    timeZone: string;
};

/** The grid, the time and value axes, the tooltip, the Alert level and the Deployments every chart draws. */
export function chartAxes({
    format,
    domain,
    series,
    markers = [],
    stepMs,
    threshold,
    ticks,
    top,
    timeZone,
}: AxesOptions) {
    const span = domain[1] - domain[0];
    return [
        <CartesianGrid key="grid" vertical={false} stroke="var(--chart-grid)" horizontalValues={ticks} />,
        <XAxis
            key="x"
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
        />,
        <YAxis
            key="y"
            width={Math.max(GUTTER, valueAxisWidth(ticks.map(format)))}
            tick={<ValueTick format={format} />}
            tickLine={false}
            axisLine={false}
            ticks={ticks}
            domain={[0, top]}
        />,
        <Tooltip
            key="tooltip"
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
        />,
        ...referenceLines(threshold, top, markers),
    ];
}

/**
 * The Alert level as a dashed line, left out only above a fixed axis top (`maxValue`), where its label would float over
 * the plot, and each Deployment as a dashed upright with its dot on top.
 */
function referenceLines(
    threshold: MetricChartProps["threshold"],
    top: number,
    markers: NonNullable<MetricChartProps["markers"]>,
) {
    const level =
        threshold && threshold.value <= top
            ? [
                  <ReferenceLine
                      key="threshold"
                      y={threshold.value}
                      stroke="var(--ink-3)"
                      strokeDasharray="5 4"
                      strokeOpacity={0.6}
                      label={<ThresholdLabel value={threshold.label} />}
                  />,
              ]
            : [];
    return [
        ...level,
        ...markers.map((marker) => (
            <ReferenceLine
                key={`marker-${marker.at}`}
                x={marker.at}
                stroke="var(--ink-4)"
                strokeDasharray="2 3"
                ifOverflow="hidden"
                label={<MarkerDot color={MARKER_COLOR[marker.result]} />}
            />
        )),
    ];
}

/** Each series as one layer of a stacked bar, the top one rounded. */
function barSeries(series: MetricChartProps["series"]) {
    return series.map(({ key, color }, index) => (
        <Bar
            key={key}
            dataKey={key}
            stackId="stack"
            fill={color}
            maxBarSize={24}
            radius={index === series.length - 1 ? [4, 4, 0, 0] : 0}
            isAnimationActive={false}
        />
    ));
}

/** Each series as a line over a light wash, turning to the warning colour past the Alert level when it crosses it. */
function areaSeries({
    series,
    rows,
    curve,
    over,
    overId,
}: {
    series: MetricChartProps["series"];
    rows: ReturnType<typeof withGaps>;
    curve: NonNullable<MetricChartProps["curve"]>;
    over: number | undefined;
    overId: string;
}) {
    return [
        ...(over === undefined
            ? []
            : series.map(({ key, color }) => (
                  <OverStroke key={`over-${key}`} id={`${overId}-${key}`} color={color} share={over} />
              ))),
        ...series.map(({ key, color }) => (
            <Area
                key={key}
                dataKey={key}
                type={curve}
                stroke={over === undefined ? color : `url(#${overId}-${key})`}
                strokeWidth={1.5}
                fill={color}
                fillOpacity={0.08}
                dot={<LoneDot lone={lonePoints(rows, key)} color={color} />}
                activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--surface)", fill: color }}
                connectNulls={false}
                isAnimationActive={false}
            />
        )),
    ];
}

/**
 * The value axis's top and ticks, and how far up the Alert level sits when the series reaches it, as a share of the
 * axis, for the line's warning colour above it.
 */
function chartScale({
    points,
    series,
    kind,
    bytes,
    maxValue,
    threshold,
}: Pick<MetricChartProps, "points" | "series" | "maxValue" | "threshold"> & {
    kind: NonNullable<MetricChartProps["kind"]>;
    bytes: boolean;
}) {
    const highest = highestValue(points, series, kind);
    // The axis reaches the Alert level, with room for its label, as the design's chart does: the legend names the
    // level, so the plot always draws its line. A byte axis reaches 1 KB at least: below that, every tick reads "0 B".
    const reach = threshold ? Math.max(highest, threshold.value * THRESHOLD_ROOM) : highest;
    const top = maxValue ?? axisTop(reach, { floor: bytes ? 1024 : 0, base: bytes ? 1024 : 10 });
    const reached = threshold && threshold.value <= top && highest >= threshold.value;
    return { top, ticks: valueTicks(top), over: reached ? threshold.value / top : undefined };
}

/**
 * Usage over time, as the design's charts draw it: thin lines with a faint wash, or stacked columns, on three quiet
 * gridlines; the value labels flush left, five times under the plot, an Alert level as a dashed line, and each
 * Deployment as a dashed upright with its dot on top. Hovering shows the time, every series' value and any
 * Deployment that started in that interval.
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
    threshold,
    markers = [],
    height = 150,
}: MetricChartProps) {
    const { timeZone } = useTimeZoneSetting();
    // A url(#…) reference takes no punctuation, which React's ids carry.
    const overId = `over${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
    const rows = withGaps(points, stepMs);
    const { top, ticks, over } = chartScale({ points, series, kind, bytes, maxValue, threshold });
    const axes = chartAxes({ format, domain, series, markers, stepMs, threshold, ticks, top, timeZone });
    return (
        <ChartFrame className="metric-chart" style={{ height }}>
            {kind === "stacked-bar" ? (
                <BarChart data={rows} margin={CHART_MARGIN} barCategoryGap={2}>
                    {axes}
                    {barSeries(series)}
                </BarChart>
            ) : (
                <AreaChart data={rows} margin={CHART_MARGIN}>
                    {axes}
                    {areaSeries({ series, rows, curve, over, overId })}
                </AreaChart>
            )}
        </ChartFrame>
    );
}

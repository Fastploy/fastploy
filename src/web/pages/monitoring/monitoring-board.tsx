import * as TabsPrimitive from "@radix-ui/react-tabs";
import { IconChevronRight, IconSelector } from "@tabler/icons-react";
import { lazy, memo, type ReactNode, Suspense, useMemo } from "react";
import { formatByteRate, formatBytes, formatPercent } from "@/shared/format/number";
import type { MetricMarker, MetricRange, ServerMetricPoint } from "@/shared/model/metrics.model";
import { serverPath } from "@/shared/utils/dashboard-paths.utils";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { MoreRows } from "@/web/components/custom/list-limit";
import type { ChartSeries } from "@/web/components/custom/metric-chart";
import { ChartMarksLegend } from "@/web/components/custom/metric-chart-card";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import type { ProblemPresentation } from "@/web/lib/api/problem-ui";
import { type ChartPoint, hasValue, rangeWindow } from "@/web/lib/utils/metric-chart.utils";
import { cn } from "@/web/lib/utils/utils";
import {
    diskTrend,
    grewText,
    rangeNote,
    rangeWords,
    roomText,
    SERVER_ROWS_SHOWN,
    type ServerUsage,
    STAT_NAMES,
    type StatTile,
    serverKey,
    shareOf,
    shareTone,
    toneText,
    type UsageStat,
    warnLevel,
} from "./monitoring.utils";
import type { MonitoringChartProps } from "./monitoring-chart";
import { lineRows, networkRows, stretchKey } from "./monitoring-lines.utils";
import { Spark } from "./spark";
import type { ServerLine } from "./use-server-lines";

// Recharts loads with the chart, not with the page.
const MonitoringChart = lazy(() => import("./monitoring-chart"));

/** The chart's lines, one colour each; past four Servers it draws the four busiest, or the four picked. */
const LINE_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)"];
export const LINES_SHOWN = 4;

/** Live points arrive every ten seconds, between the stored minute rows. */
const LIVE_STEP_MS = 10_000;

/**
 * The tiles over the chart, which are also its tabs: the measure each one names is the one drawn below. They sit in
 * a Radix Tabs root (UsageBoard), which gives them their ids, arrow keys and the panel's label.
 */
export function StatTiles({
    tiles,
    live,
    loading,
}: {
    tiles: StatTile[];
    live: boolean;
    /** Until the Servers load: each tile keeps its loaded height, so nothing below moves when they arrive. */
    loading: boolean;
}) {
    return (
        <TabsPrimitive.List className="stats four" aria-label="Usage">
            {tiles.map((tile) => (
                <TabsPrimitive.Trigger
                    key={tile.stat}
                    value={tile.stat}
                    className="stat focus-visible:focus-ring-inset"
                >
                    <span className="stat-label">
                        {STAT_NAMES[tile.stat]}
                        {live && " · now"}
                    </span>
                    <span className="stat-value">
                        {loading ? (
                            <span className="skel stat-skel" />
                        ) : tile.value === undefined ? (
                            <span>–</span>
                        ) : (
                            <span className={toneText(tile.tone)}>
                                {tile.value}
                                <small>{tile.unit === "%" ? "%" : ` ${tile.unit}`}</small>
                            </span>
                        )}
                        {tile.who && <span className="who">{tile.who}</span>}
                    </span>
                    <span className="stat-ctx">{loading ? "\u00a0" : tile.context}</span>
                </TabsPrimitive.Trigger>
            ))}
        </TabsPrimitive.List>
    );
}

/** Which Servers the chart draws: every one up to four, else the four busiest unless some were picked. */
export function LinesPicker({
    servers,
    picked,
    onPick,
}: {
    /** Every Server in view, busiest first. */
    servers: ServerUsage[];
    picked: string[] | undefined;
    onPick: (keys: string[] | undefined) => void;
}) {
    const chosen = new Set(picked ?? []);
    const toggle = (key: string) => {
        const current = picked ?? [];
        if (current.includes(key)) {
            const rest = current.filter((each) => each !== key);
            onPick(rest.length > 0 ? rest : undefined);
            return;
        }
        // A fifth pick drops the oldest, so the chart keeps four lines it can tell apart.
        onPick([...current, key].slice(-LINES_SHOWN));
    };
    return (
        <DropdownMenu>
            <DropdownMenuTrigger className="picker focus-visible:focus-ring">
                <span className="picker-label">Lines</span>
                <span className="picker-value">
                    {picked
                        ? `${picked.length} picked of ${servers.length}`
                        : `${LINES_SHOWN} busiest of ${servers.length}`}
                </span>
                <IconSelector aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-64">
                <DropdownMenuCheckboxItem checked={!picked} onCheckedChange={() => onPick(undefined)}>
                    {LINES_SHOWN} busiest
                </DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Pick up to {LINES_SHOWN}</DropdownMenuLabel>
                {servers.map((server) => (
                    <DropdownMenuCheckboxItem
                        key={serverKey(server)}
                        checked={chosen.has(serverKey(server))}
                        onSelect={(event) => event.preventDefault()}
                        onCheckedChange={() => toggle(serverKey(server))}
                    >
                        <span className="truncate">{server.name}</span>
                    </DropdownMenuCheckboxItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

function Legend({ series, markers, threshold }: { series: ChartSeries[]; markers: boolean; threshold?: string }) {
    return (
        <div className="legend">
            {series.map(({ key, label, color }) => (
                <span key={key}>
                    <i style={{ background: color }} aria-hidden="true" />
                    {label}
                </span>
            ))}
            <ChartMarksLegend markers={markers} threshold={threshold} />
        </div>
    );
}

/** The ranges whose Deployments the chart marks: over a week or a month they would crowd it into a fence. */
const MARKED_RANGES: ReadonlySet<MetricRange> = new Set(["live", "1h", "6h", "24h"]);
/** One empty list, so the memoised chart does not draw again for a fresh one each render. */
const NO_MARKERS: MetricMarker[] = [];

type ChartLines = {
    /** One entry per line, for the legend. */
    legend: ChartSeries[];
    /** One entry per stretch of a line, for the chart; a Server's stretches share its colour and name. */
    drawn: ChartSeries[];
    /** Undefined while a line it draws is still loading. */
    rows?: ChartPoint[];
};

const NETWORK_SERIES: ChartSeries[] = [
    { key: "out", label: "Out", color: LINE_COLORS[0] },
    { key: "in", label: "In", color: LINE_COLORS[2] },
];

/** Out and In for the network, from the summed series; a line per Server for a share, cut at its gaps. */
function chartLines(
    stat: Exclude<UsageStat, "disk">,
    lines: ServerLine[],
    summed: ServerMetricPoint[] | undefined,
    span: { stepMs: number; snapMs: number },
): ChartLines {
    if (stat === "network")
        return { legend: NETWORK_SERIES, drawn: NETWORK_SERIES, rows: summed && networkRows(summed) };
    const legend = lines.map((line, index) => ({
        key: line.key,
        label: line.points === null ? `${line.name} couldn't be read` : line.name,
        color: LINE_COLORS[index % LINE_COLORS.length],
    }));
    if (lines.some(({ points }) => points === undefined)) return { legend, drawn: legend };
    const { rows, stretches } = lineRows(lines, stat, span.snapMs, span.stepMs);
    const drawn = legend.flatMap((line) =>
        Array.from({ length: stretches.get(line.key) ?? 1 }, (_, stretch) => ({
            ...line,
            key: stretchKey(line.key, stretch),
        })),
    );
    return { legend, drawn, rows };
}

const PLOT_SKELETON = <div className="skel h-full w-full" />;

/** Why there is nothing to draw, and what reads it again. */
type PlotFailure = { presentation: ProblemPresentation; onRetry: () => Promise<unknown> };

/** How the plot draws the network's bytes, Out and In, and a share, a line per Server up to 100%. */
const NETWORK_PLOT = { joined: false, format: formatByteRate, bytes: true };
const SHARE_PLOT = { joined: true, format: formatPercent, maxValue: 100 };

/**
 * The plot under the chart's head: why its series couldn't be read, a skeleton of its height while loading, a note while the range holds no reading of
 * the lines drawn, rather than an empty grid.
 */
function ChartPlot({
    rows,
    label,
    failure,
    ...chart
}: { rows?: ChartPoint[]; label: string; failure?: PlotFailure } & Omit<MonitoringChartProps, "rows">) {
    if (failure)
        return (
            <div className="chart-plot">
                <ErrorBlock {...failure} />
            </div>
        );
    if (!rows) return <div className="chart-plot">{PLOT_SKELETON}</div>;
    if (!hasValue(rows, chart.series))
        return (
            <div className="chart-plot">
                <p className="chart-empty">
                    No data for this range yet. Charts fill in a minute after Fastploy starts recording.
                </p>
            </div>
        );
    // Only a drawn chart is an image; its skeleton and its note are not.
    return (
        <div className="chart-plot" role="img" aria-label={label}>
            <Suspense fallback={PLOT_SKELETON}>
                <MonitoringChart rows={rows} {...chart} />
            </Suspense>
        </div>
    );
}

/**
 * The chosen measure over the range: a line per Server for a share, Out and In summed for the network. The disk
 * measure draws no lines: disks barely move over a range, so it ranks the Servers instead (DiskRanking). `lines`,
 * the Servers drawn, is unset while the Servers load, and `now` is 0 until the first series answers; the plot keeps
 * its height meanwhile.
 */
export function UsageChart({
    stat,
    range,
    now,
    lines,
    summed,
    markers = NO_MARKERS,
    threshold,
    picker,
    loading,
    failure,
}: {
    stat: Exclude<UsageStat, "disk">;
    range: MetricRange;
    now: number;
    lines?: ServerLine[];
    summed: ServerMetricPoint[] | undefined;
    /** The Deployments on the Compute in view, from the summed series. */
    markers?: MetricMarker[];
    /** The Organization's Alert level for a share; the network has none. */
    threshold?: number;
    picker?: ReactNode;
    /** Another range is on its way: the chart dims and stays until it is in. */
    loading: boolean;
    failure?: PlotFailure;
}) {
    const span = rangeWindow(range, now);
    // Live points take rows of their own ten seconds between the stored minute rows; a line breaks only where a
    // stored row is missing.
    const snapMs = range === "live" ? LIVE_STEP_MS : span.stepMs;
    const ready = lines !== undefined && now > 0;
    const chart = useMemo(
        () => chartLines(stat, lines ?? [], summed, { stepMs: span.stepMs, snapMs }),
        [stat, lines, summed, span.stepMs, snapMs],
    );
    const level = threshold === undefined ? undefined : { value: threshold, label: `Alert at ${threshold}%` };
    const marked = MARKED_RANGES.has(range) ? markers : NO_MARKERS;
    return (
        <div className="chart-wrap">
            <div className="chart-head">
                {picker}
                <Legend series={chart.legend} markers={marked.length > 0} threshold={level?.label} />
                <span className="end">{rangeNote(range)}</span>
            </div>
            <div aria-busy={loading} className={cn("transition-opacity duration-fast", loading && "opacity-60")}>
                <ChartPlot
                    {...(stat === "network" ? NETWORK_PLOT : SHARE_PLOT)}
                    label={`${STAT_NAMES[stat]}, ${rangeWords(range)}`}
                    failure={failure}
                    rows={ready ? chart.rows : undefined}
                    series={chart.drawn}
                    domain={span.domain}
                    stepMs={span.stepMs}
                    threshold={level}
                    markers={marked}
                />
            </div>
        </div>
    );
}

/**
 * Where the disk's growth over the range leads: only over a day or more, where a day's rate means something. Over a
 * shorter range it says what the disk gained, which the trend column says too, so that line shows only where the
 * trend column is hidden.
 */
function DiskProjection({ points, range }: { points?: ServerLine["points"]; range: MetricRange }) {
    const trend = points && diskTrend(points);
    if (!trend) return <div className="proj" />;
    if (trend.perDay === undefined)
        return <div className="proj short">{`${grewText(trend.grewBytes)} over the ${rangeWords(range)}`}</div>;
    if (trend.perDay < 50 * 1024 ** 2)
        return (
            <div className="proj">
                <b>Not growing</b>
            </div>
        );
    return (
        <div className="proj">
            <b>+{formatBytes(trend.perDay)} a day</b>
            {trend.daysLeft !== undefined && (
                <>
                    {" · "}
                    <span className={cn(trend.daysLeft <= 14 && "text-warn-text")}>{roomText(trend.daysLeft)}</span>
                </>
            )}
        </div>
    );
}

/** The disk's line over the range and what it gained; a Server without a history read shows neither. */
function DiskGrowth({
    points,
    tone,
    range,
}: {
    points?: ServerLine["points"];
    tone?: "warn" | "danger";
    range: MetricRange;
}) {
    const trend = points && diskTrend(points);
    return (
        <div className="trend">
            {points && points.length > 1 ? (
                <Spark
                    values={points.map(({ diskUsedBytes }) => diskUsedBytes)}
                    tone={tone}
                    label={`Disk used, ${rangeWords(range)}`}
                    fit
                />
            ) : (
                <span />
            )}
            <span>{trend ? grewText(trend.grewBytes) : ""}</span>
        </div>
    );
}

/** A Server's disk: how full against the level, its growth over the range, and where that rate leads. */
function DiskRow({
    server,
    points,
    range,
    threshold,
}: {
    server: ServerUsage;
    points?: ServerLine["points"];
    range: MetricRange;
    threshold?: number;
}) {
    const share = shareOf(server, "disk") ?? 0;
    const tone = shareTone(share, "disk");
    return (
        <Link href={serverPath(server.computeId, server.name)} className="disk-row focus-visible:focus-ring-inset">
            <div className="stack-2">
                <span title={server.name}>{server.name}</span>
                <span className="truncate" title={`Compute ${server.computeName}`}>
                    Compute {server.computeName}
                </span>
            </div>
            <div className="use">
                <div className="nums">
                    <b className={toneText(tone)}>{formatPercent(share)}</b>
                    <span>
                        {formatBytes(server.diskUsageAbsolut ?? 0)} of {formatBytes(server.diskUsageCapacity ?? 0)}
                    </span>
                </div>
                <div className="bar">
                    <span className={cn("meter", tone)}>
                        <span style={{ width: `${Math.min(100, share)}%` }} />
                    </span>
                    {threshold !== undefined && <span className="rule" style={{ left: `${threshold}%` }} />}
                </div>
            </div>
            <DiskGrowth points={points} tone={tone} range={range} />
            <DiskProjection points={points} range={range} />
            <IconChevronRight className="size-3.5" aria-hidden="true" />
        </Link>
    );
}

const DISK_ROWS_SHOWN = SERVER_ROWS_SHOWN;

/**
 * The disk tab: every Server that reports a disk, fullest first. `servers` comes in that order and is unset while
 * it loads; the rows on screen have a history read, so a trend. The page keeps `open`, shared with the Servers table.
 */
export const DiskRanking = memo(function DiskRanking({
    servers,
    lines,
    range,
    threshold,
    open,
    onToggle,
}: {
    servers?: ServerUsage[];
    lines: ServerLine[];
    range: MetricRange;
    threshold?: number;
    open: boolean;
    onToggle: () => void;
}) {
    const ranked = (servers ?? []).filter((server) => server.diskUsageCapacity);
    const pointsOf = new Map(lines.map((line) => [line.key, line.points]));
    const past = ranked.filter((server) => shareTone(shareOf(server, "disk"), "disk"));
    return (
        <div className="disk-view">
            <div className="disk-head">
                <span>
                    Servers by disk, fullest first
                    {past.length > 0 && (
                        <>
                            {" · "}
                            <span className="text-warn-text">
                                {past.length === 1 ? `${past[0].name} is` : `${past.length} are`} past{" "}
                                {warnLevel("disk")}%
                            </span>
                        </>
                    )}
                    {` · growth over the ${rangeWords(range)}`}
                </span>
                {threshold !== undefined && (
                    <span className="end legend">
                        <span>
                            <i className="thr-v" aria-hidden="true" />
                            Alert at {threshold}%
                        </span>
                    </span>
                )}
            </div>
            {!servers ? (
                <div className="chart-plot">{PLOT_SKELETON}</div>
            ) : ranked.length === 0 ? (
                <p className="chart-empty">No Server reports its disk yet.</p>
            ) : (
                <div className="disk-rank">
                    <MoreRows
                        limit={DISK_ROWS_SHOWN}
                        noun="Servers"
                        open={open}
                        onToggle={onToggle}
                        rows={ranked.map((server) => (
                            <DiskRow
                                key={serverKey(server)}
                                server={server}
                                points={pointsOf.get(serverKey(server))}
                                range={range}
                                threshold={threshold}
                            />
                        ))}
                    />
                </div>
            )}
        </div>
    );
});

import { METRIC_RANGES, type MetricMarker, type MetricRange, RESOLUTION_MS } from "@/shared/model/metrics.model";

export type ChartPoint = { at: number } & Record<string, number | null>;

/** The span and point spacing a chart of the range draws, ending at `now`. */
export function rangeWindow(range: MetricRange, now: number) {
    const { ms, resolution } = METRIC_RANGES[range];
    return { domain: [now - ms, now] as [number, number], stepMs: RESOLUTION_MS[resolution] };
}

/** Rows for the chart, with an empty row wherever points are further apart than allowed, so lines break there. */
export function withGaps(points: ChartPoint[], stepMs: number): ChartPoint[] {
    const rows: ChartPoint[] = [];
    for (const point of points) {
        const previous = rows[rows.length - 1];
        if (previous && point.at - previous.at > 2.5 * stepMs) rows.push({ at: previous.at + stepMs });
        rows.push(point);
    }
    return rows;
}

/** The largest value drawn: of any series, or of the stacked columns' totals. */
export function highestValue(points: ChartPoint[], series: { key: string }[], kind: "area" | "stacked-bar") {
    let highest = 0;
    for (const point of points) {
        const values = series.map(({ key }) => point[key] ?? 0);
        const top = kind === "stacked-bar" ? values.reduce((a, b) => a + b, 0) : Math.max(...values);
        highest = Math.max(highest, top);
    }
    return highest;
}

const NICE_STEPS = [1, 2, 3, 4, 5, 6, 8, 10];

/**
 * The round number an axis ends at, just above `value`, whose half is round too: 0.4, 3, 500. With base 1024 it
 * is round in the unit the value shows in, so a byte axis ends at 300 KB rather than at 307.2 KB.
 */
export function niceCeiling(value: number, base = 10): number {
    if (!(value > 0)) return 1;
    if (base !== 10) {
        const unit = base ** Math.max(0, Math.floor(Math.log(value) / Math.log(base)));
        const top = niceCeiling(value / unit);
        // 1000 KB reads worse than 1 MB, the next unit.
        return top >= 1000 ? unit * base : top * unit;
    }
    const unit = 10 ** Math.floor(Math.log10(value));
    const step = NICE_STEPS.find((candidate) => candidate >= (value / unit) * (1 - 1e-9)) ?? 10;
    // Rounded, so 6 × 0.1 ends the axis at 0.6 rather than 0.6000000000000001.
    return Number((step * unit).toPrecision(12));
}

/** How far above the Alert level a chart's axis reaches at least, so the level's label sits inside the plot. */
export const THRESHOLD_ROOM = 1.15;

/** Data under this share of the axis's bound gets an axis of its own (`axisTop`). */
const QUIET_SHARE = 0.2;

/**
 * The top of the value axis. `top` (100 for a share) or `limit` (such as an App's CPU limit) bound it while the data
 * reaches a fifth of them; quieter data, such as an idle Server's 0.4% CPU, ends the axis at a round number just above
 * it instead, since on an axis to 100 its line would lie on the axis itself, unseen. `floor` is the least top: 1% for
 * a share, 1 KB for bytes, where smaller ticks would all read alike.
 */
export function axisTop(
    highest: number,
    { top, limit, floor = 0, base = 10 }: { top?: number; limit?: number; floor?: number; base?: number },
): number {
    const fitted = niceCeiling(Math.max(highest * 1.05, floor), base);
    const bound = top ?? limit;
    if (bound === undefined || highest < bound * QUIET_SHARE) return fitted;
    return top ?? niceCeiling(Math.max(highest * 1.05, bound, floor), base);
}

const isValue = (value: number | null | undefined): value is number => typeof value === "number";

/**
 * The rows where a series has a value that no line reaches: alone between gaps, or, when the chart joins a line across
 * rows that lack it, the series' only value. A line needs two points, so the chart draws a dot there instead.
 */
export function lonePoints(rows: ChartPoint[], key: string, joined = false): Set<number> {
    const indexes = rows.flatMap((row, index) => (isValue(row[key]) ? [index] : []));
    if (joined) return new Set(indexes.length === 1 ? indexes : []);
    return new Set(indexes.filter((index) => !isValue(rows[index - 1]?.[key]) && !isValue(rows[index + 1]?.[key])));
}

/** Whether any series has a reading to draw: a range can hold rows whose series are all empty. */
export function hasValue(rows: ChartPoint[], series: { key: string }[]) {
    return rows.some((row) => series.some(({ key }) => isValue(row[key])));
}

/** Axis ticks at zero, half and the top: enough to read a value without crowding a small chart. */
export function valueTicks(top: number) {
    return [0, top / 2, top];
}

/**
 * Room for the longest value label on one line, so ticks such as "600 MB" never wrap or clip: 7.5 px a character
 * covers the widest letters of the 12 px axis text, and 12 px the gap Recharts keeps before the plot.
 */
export function valueAxisWidth(labels: string[]) {
    return Math.ceil(Math.max(0, ...labels.map((label) => label.length)) * 7.5) + 12;
}

/** The left gutter a chart's value labels sit in, at least this wide so charts stacked in a column line up. */
export const GUTTER = 60;
/** Room under a chart's plot for its time labels. */
export const PAD_BOTTOM = 20;
/** Room above the plot for the top value label; the time axis holds its own room under it. */
export const CHART_MARGIN = { top: 10, right: 0, bottom: 0, left: 0 };

/** A Deployment marker's dot: grey succeeded, red failed, amber still rolling out. Status colours, never a series'. */
export const MARKER_COLOR: Record<MetricMarker["result"], string> = {
    succeeded: "var(--ink-3)",
    failed: "var(--danger)",
    deploying: "var(--warn)",
};

/** Five time-axis ticks spread evenly over the span, both ends included, as the design's charts label it. */
export function edgeTicks([start, end]: [number, number]) {
    return [0, 0.25, 0.5, 0.75, 1].map((share) => Math.round(start + share * (end - start)));
}

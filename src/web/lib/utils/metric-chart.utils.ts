import { zoneOffsetMs } from "@/shared/format/date";
import { METRIC_RANGES, type MetricRange, RESOLUTION_MS } from "@/shared/model/metrics.model";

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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TIME_STEPS = [
    MINUTE,
    2 * MINUTE,
    5 * MINUTE,
    10 * MINUTE,
    15 * MINUTE,
    30 * MINUTE,
    HOUR,
    2 * HOUR,
    3 * HOUR,
    6 * HOUR,
    12 * HOUR,
    DAY,
    2 * DAY,
    7 * DAY,
];

/**
 * Time-axis ticks at round times on the zone's clock, such as every 10 minutes or each midnight, at most `count`
 * of them. None sits at the very edges, where its label would hang off the chart.
 */
export function timeTicks([start, end]: [number, number], timeZone: string, count = 6) {
    const span = end - start;
    const step = TIME_STEPS.find((candidate) => span / candidate <= count) ?? 7 * DAY;
    const offset = zoneOffsetMs(start, timeZone);
    const ticks: number[] = [];
    for (let wall = Math.ceil((start + offset) / step) * step; wall - offset <= end + DAY; wall += step) {
        // The offset of the tick itself, so ticks stay on the zone's midnights across a daylight-saving change.
        const at = wall - zoneOffsetMs(wall - offset, timeZone);
        if (at > start + span * 0.04 && at < end - span * 0.04) ticks.push(at);
    }
    return ticks;
}

import type { ServerMetricPoint } from "@/shared/model/metrics.model";
import type { ChartPoint } from "@/web/lib/utils/metric-chart.utils";
import { pointShare, type ServerUsage, type ShareStat, serverKey } from "./monitoring.utils";
import type { ServerLine } from "./use-server-lines";

/**
 * Where each of a Server's points sits on the chart's grid. Each Compute samples on its own clock, so a point is
 * placed after the Server's previous one by the whole steps between the two samples: points a little early and late
 * around a step's edge keep a step each instead of sharing one or skipping one. Once that drifts a whole step from
 * the point's own time it counts from the previous placed point instead, so no error builds up. The first point
 * takes the nearest step of `anchorMs`, the stored rows' interval, so every Server's stored rows meet on one grid.
 */
export function snappedTimes(times: number[], stepMs: number, anchorMs = stepMs) {
    const placed: number[] = [];
    times.forEach((at, index) => {
        const previous = placed[index - 1];
        if (previous === undefined) {
            placed.push(Math.round(at / anchorMs) * anchorMs);
            return;
        }
        const steps = (from: number) => Math.max(1, Math.round((at - from) / stepMs));
        const kept = previous + steps(times[index - 1]) * stepMs;
        placed.push(Math.abs(kept - at) < stepMs ? kept : previous + steps(previous) * stepMs);
    });
    return placed;
}

/** A line's key in the chart's rows for its nth stretch, the run of points between two gaps. */
export const stretchKey = (key: string, stretch: number) => (stretch === 0 ? key : `${key}~${stretch}`);

type LineRows = {
    rows: ChartPoint[];
    /** How many stretches each line has: a line breaks only where its Server sent nothing for 2.5 of `gapMs`. */
    stretches: Map<string, number>;
};

/**
 * The chart's rows, each Server's share under its stretch's key. Servers sample at their own moments, so a row
 * needn't hold every line; the chart joins each stretch's points across the rows it lacks, and draws a gap only
 * between stretches.
 */
export function lineRows(lines: ServerLine[], stat: ShareStat, stepMs: number, gapMs = stepMs): LineRows {
    const rows = new Map<number, ChartPoint>();
    const stretches = new Map<string, number>();
    for (const { key, points: read } of lines) {
        const points = read ?? [];
        const times = snappedTimes(
            points.map(({ at }) => at),
            stepMs,
            gapMs,
        );
        let stretch = 0;
        points.forEach((point, index) => {
            const at = times[index];
            if (index > 0 && at - times[index - 1] > 2.5 * gapMs) stretch += 1;
            const row: ChartPoint = rows.get(at) ?? { at };
            row[stretchKey(key, stretch)] = pointShare(point, stat);
            rows.set(at, row);
        });
        stretches.set(key, stretch + 1);
    }
    return { rows: [...rows.values()].sort((a, b) => a.at - b.at), stretches };
}

/** The Servers' traffic out and in, summed, as the chart's two lines. */
export function networkRows(points: ServerMetricPoint[]): ChartPoint[] {
    return points.map((point) => ({
        at: point.at,
        out: point.networkOutBytesPerSecond,
        in: point.networkInBytesPerSecond,
    }));
}

/**
 * The Servers the chart draws: those picked that are still in view, else the first `count` of `busiest`. They come
 * back in name order, so a Server keeps its colour while the busiest swap places from one refresh to the next.
 */
export function drawnServers(busiest: ServerUsage[], picked: string[] | undefined, count: number) {
    const chosen = picked?.flatMap((key) => busiest.filter((server) => serverKey(server) === key)) ?? [];
    const drawn = chosen.length > 0 ? chosen : busiest.slice(0, count);
    return drawn.toSorted((a, b) => a.name.localeCompare(b.name) || serverKey(a).localeCompare(serverKey(b)));
}

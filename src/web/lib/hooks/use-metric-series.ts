import { useCallback, useState } from "react";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import {
    METRIC_RANGES,
    type MetricRange,
    type MetricSeries,
    type ServerMetricPoint,
} from "@/shared/model/metrics.model";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSerializedPolling } from "./use-serialized-polling";

/** Stored history gains a row a minute. */
const HISTORY_REFRESH_MS = 60_000;
/** Live usage is read again at the Compute every ten seconds; see LIVE_SAMPLE_MS. */
const LIVE_REFRESH_MS = 10_000;

type Point = { at: number };

/** Appends a live point newer than the last one and drops points older than the Live range. */
export function appendLivePoint<P extends Point>(points: P[], point: P, now = Date.now()): P[] {
    const last = points[points.length - 1];
    const next = last && point.at <= last.at ? points : [...points, point];
    const since = now - METRIC_RANGES.live.ms;
    return next.filter(({ at }) => at >= since);
}

/** Stored points, followed by the live points newer than the last of them. */
export function mergeHistory<P extends Point>(history: P[], shown: P[]): P[] {
    const lastStored = history[history.length - 1]?.at ?? Number.NEGATIVE_INFINITY;
    return [...history, ...shown.filter(({ at }) => at > lastStored)];
}

/**
 * A chart's points for one range, kept fresh: stored history reloads every minute, and the Live range adds a point
 * read from the Compute every ten seconds. A loader rejects when it fails; a failed refresh keeps the points on
 * screen and marks them stale.
 * Both loaders must be stable; render the user of this hook with `key={range}` so a new range starts empty.
 */
export function useMetricSeries<P extends Point>(
    range: MetricRange,
    loadSeries: (range: MetricRange) => Promise<MetricSeries<P> | undefined>,
    loadLive: () => Promise<P | undefined | null>,
) {
    const [series, setSeries] = useState<MetricSeries<P>>();
    const [stale, setStale] = useState(false);
    // When the points were last refreshed: charts end there, so a render never reads the clock.
    const [now, setNow] = useState(0);

    const refreshHistory = useCallback(async () => {
        const result = await loadSeries(range).catch(() => undefined);
        if (!result) {
            setStale(true);
            return;
        }
        const { points, markers } = result;
        setStale(false);
        setNow(Date.now());
        setSeries((shown) => ({
            markers,
            points: range === "live" ? mergeHistory(points, shown?.points ?? []) : points,
        }));
    }, [loadSeries, range]);

    const refreshLive = useCallback(async () => {
        const loaded = await loadLive().then(
            (point) => ({ point }),
            () => undefined,
        );
        if (!loaded) {
            setStale(true);
            return;
        }
        setStale(false);
        setNow(Date.now());
        const { point } = loaded;
        if (point) setSeries((shown) => shown && { ...shown, points: appendLivePoint(shown.points, point) });
    }, [loadLive]);

    useSerializedPolling(refreshHistory, HISTORY_REFRESH_MS, true);
    useSerializedPolling(refreshLive, LIVE_REFRESH_MS, false, range === "live");

    return { series, stale, now };
}

type LivePoints = { scope: string; seen: number; points: ServerMetricPoint[] };

/**
 * The live points once the latest answer counts: afresh for another scope, and each answer once, when it arrives, so
 * the points it adds outlive the query's next answer. Undefined when nothing changes.
 */
function livePointsAfter(
    shown: LivePoints,
    scope: string,
    answer: { data?: { point?: ServerMetricPoint | null }; dataUpdatedAt: number } | undefined,
): LivePoints | undefined {
    if (shown.scope !== scope) return { scope, seen: 0, points: [] };
    if (!answer?.data || answer.dataUpdatedAt === shown.seen) return undefined;
    const { point } = answer.data;
    const points = point ? appendLivePoint(shown.points, point, answer.dataUpdatedAt) : shown.points;
    return { scope, seen: answer.dataUpdatedAt, points };
}

/**
 * Servers' usage over one range, kept fresh: one Server's when `serverName` names it, otherwise the Servers of the
 * Compute named, or of every Compute, summed. Stored history is read again every minute, and the Live range adds a
 * point read from the Compute every ten seconds. A failed refresh keeps the points on screen and marks them stale.
 * A new range or scope starts its live points empty.
 */
export function useServerMetricSeries(range: MetricRange, computeId?: string, serverName?: string) {
    const filters = { computeId, serverName };
    const history = useApiQuery(
        monitoringContracts.getServerSeries,
        { query: { ...filters, range } },
        { refetchInterval: HISTORY_REFRESH_MS },
    );
    const live = useApiQuery(
        monitoringContracts.getLiveServerUsage,
        { query: filters },
        { refetchInterval: LIVE_REFRESH_MS, enabled: range === "live" },
    );
    // Another range or scope starts its live points afresh, so a page needn't remount to switch.
    const scope = `${range}:${computeId ?? ""}:${serverName ?? ""}`;
    const [shown, setShown] = useState<LivePoints>({ scope, seen: 0, points: [] });
    const next = livePointsAfter(shown, scope, range === "live" ? live : undefined);
    if (next) setShown(next);
    const livePoints = next?.points ?? shown.points;

    const series = history.data && {
        markers: history.data.markers,
        points: range === "live" ? mergeHistory(history.data.points, livePoints) : history.data.points,
    };
    const stale = history.isError || (range === "live" && live.isError);
    // When the points were last refreshed: charts end there, so a render never reads the clock.
    const now = Math.max(history.dataUpdatedAt, range === "live" ? live.dataUpdatedAt : 0);
    return { series, stale, now };
}

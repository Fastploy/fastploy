import type { UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import { METRIC_RANGES, type MetricRange } from "@/shared/model/metrics.model";
import { useApiQuery } from "@/web/lib/api/use-api";

/**
 * How a chart reads its stored history, which gains a row a minute. `useShownRange` may have watched a read fail just
 * before the chart shows its range: the chart says so and offers to try again rather than reading it once more first.
 */
export const HISTORY_READ = { refetchInterval: 60_000, retryOnMount: false } as const;
/** Live usage is read again at the Compute every ten seconds; see LIVE_SAMPLE_MS. */
export const LIVE_REFRESH_MS = 10_000;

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

type LivePoints<P> = { scope: string; seen: number; points: P[] };
/** The latest live read: its point, if the Compute had one, and when it answered, 0 before it has. */
type LiveAnswer<P> = { point: P | null | undefined; at: number; isError: boolean };

/**
 * The live points once the latest answer counts: afresh for another scope, and each answer once, when it arrives, so
 * the points it adds outlive the query's next answer. Undefined when nothing changes.
 */
function livePointsAfter<P extends Point>(
    shown: LivePoints<P>,
    scope: string,
    answer: LiveAnswer<P> | undefined,
): LivePoints<P> | undefined {
    if (shown.scope !== scope) return { scope, seen: 0, points: [] };
    if (!answer || answer.at === 0 || answer.at === shown.seen) return undefined;
    const points = answer.point ? appendLivePoint(shown.points, answer.point, answer.at) : shown.points;
    return { scope, seen: answer.at, points };
}

/**
 * A chart's points: stored history, followed on the Live range by the points read since, `live`. A failed refresh keeps
 * the points on screen and marks them stale; `failed` is set only while there are none to show. Another `scope`, a
 * range or what is measured, starts its live points afresh, so a page needn't remount to switch.
 */
function useSeries<P extends Point, S extends { points: P[] }>(
    history: UseQueryResult<S, unknown>,
    scope: string,
    live: LiveAnswer<P> | undefined,
) {
    const [shown, setShown] = useState<LivePoints<P>>({ scope, seen: 0, points: [] });
    const next = livePointsAfter(shown, scope, live);
    if (next) setShown(next);
    const livePoints = next?.points ?? shown.points;
    const series = history.data && {
        ...history.data,
        points: live ? mergeHistory(history.data.points, livePoints) : history.data.points,
    };
    return {
        series,
        stale: series !== undefined && (history.isError || live?.isError === true),
        failed: history.isLoadingError ? { error: history.error } : undefined,
        retry: history.refetch,
        // When the points were last refreshed: charts end there, so a render never reads the clock.
        now: Math.max(history.dataUpdatedAt, live?.at ?? 0),
    };
}

/** An App's usage over one range, summed over its Replicas, kept fresh. */
export function useAppMetricSeries(range: MetricRange, appId: string) {
    const params = { appId };
    const history = useApiQuery(appContracts.getAppMetrics, { params, query: { range } }, HISTORY_READ);
    const live = useApiQuery(
        appContracts.getLiveAppMetrics,
        { params },
        { refetchInterval: LIVE_REFRESH_MS, enabled: range === "live" },
    );
    return useSeries(
        history,
        `${range}:${appId}`,
        range === "live" ? { point: live.data, at: live.dataUpdatedAt, isError: live.isError } : undefined,
    );
}

/**
 * Servers' usage over one range, kept fresh: one Server's when `serverName` names it, otherwise the Servers of the
 * Compute named, or of every Compute, summed.
 */
export function useServerMetricSeries(range: MetricRange, computeId?: string, serverName?: string) {
    const filters = { computeId, serverName };
    const history = useApiQuery(monitoringContracts.getServerSeries, { query: { ...filters, range } }, HISTORY_READ);
    const live = useApiQuery(
        monitoringContracts.getLiveServerUsage,
        { query: filters },
        { refetchInterval: LIVE_REFRESH_MS, enabled: range === "live" },
    );
    return useSeries(
        history,
        `${range}:${computeId ?? ""}:${serverName ?? ""}`,
        range === "live" ? { point: live.data?.point, at: live.dataUpdatedAt, isError: live.isError } : undefined,
    );
}

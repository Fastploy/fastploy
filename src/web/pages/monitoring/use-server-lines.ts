import { useQueries } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { ApiClient } from "@/shared/api/client";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import type { MetricRange, ServerMetricPoint } from "@/shared/model/metrics.model";
import { useApiContext } from "@/web/lib/api/api-provider";
import { apiQuery } from "@/web/lib/api/api-queries";
import { appendLivePoint, HISTORY_READ, LIVE_REFRESH_MS, mergeHistory } from "@/web/lib/hooks/use-metric-series";
import { type ServerUsage, serverKey } from "./monitoring.utils";

/** `points` is unset while its history loads, and null when it couldn't be read. */
export type ServerLine = { key: string; name: string; points?: ServerMetricPoint[] | null };

type ServerScope = Pick<ServerUsage, "computeId" | "name">;

type LiveState = { range: MetricRange; seen: Record<string, number>; points: Record<string, ServerMetricPoint[]> };

const scope = (server: ServerScope) => ({ computeId: server.computeId, serverName: server.name });

/**
 * The Servers as first given while the same ones stay in view: each refresh of the usage brings new objects for the
 * same Servers, and the lines depend only on which Servers they are.
 */
function useSameServers(servers: ServerScope[]): ServerScope[] {
    const [kept, setKept] = useState(servers);
    const same =
        kept.length === servers.length &&
        kept.every((server, index) => serverKey(server) === serverKey(servers[index]));
    if (!same) setKept(servers);
    return same ? kept : servers;
}

/** Each Server's stored points; TanStack shares the result's structure, so it keeps its identity until one changes. */
const storedPoints = (results: { data?: { points: ServerMetricPoint[] }; isLoadingError: boolean }[]) =>
    results.map(({ data, isLoadingError }) => (isLoadingError ? null : data?.points));

type LiveAnswer = { data?: { point?: ServerMetricPoint | null }; dataUpdatedAt: number };

/**
 * The live points once the latest answers count: afresh for another range, and each answer once, when it arrives.
 * Undefined when nothing changes.
 */
function liveAfter(shown: LiveState, range: MetricRange, servers: ServerScope[], lives: LiveAnswer[]) {
    if (shown.range !== range) return { range, seen: {}, points: {} };
    if (range !== "live") return undefined;
    const arrived = servers.flatMap((server, index) => {
        const answer = lives[index];
        const key = serverKey(server);
        return answer?.data && answer.dataUpdatedAt !== shown.seen[key]
            ? [{ key, at: answer.dataUpdatedAt, point: answer.data.point }]
            : [];
    });
    if (arrived.length === 0) return undefined;
    const next: LiveState = { range, seen: { ...shown.seen }, points: { ...shown.points } };
    for (const { key, at, point } of arrived) {
        next.seen[key] = at;
        if (point) next.points[key] = appendLivePoint(next.points[key] ?? [], point, at);
    }
    return next;
}

/** The read of one Server's stored history over the range. */
export const serverHistory = (client: ApiClient, server: ServerScope, range: MetricRange) =>
    apiQuery(client, monitoringContracts.getServerSeries, { query: { ...scope(server), range } });

/**
 * Each Server's own usage over the range, for the Servers given: stored history read again every minute, and in the
 * Live range a point read every ten seconds from each Compute in `live`, the lines the chart draws, kept for the
 * range's span. A Server is named with its Compute, since two Compute may hold Servers of the same name. The lines
 * keep their identity while no points change, so the charts and tables built from them need not draw again.
 */
export function useServerLines(range: MetricRange, given: ServerScope[], live: ReadonlySet<string>): ServerLine[] {
    const { client } = useApiContext();
    const servers = useSameServers(given);
    const stored = useQueries({
        queries: servers.map((server) => ({
            ...serverHistory(client, server, range),
            ...HISTORY_READ,
        })),
        combine: storedPoints,
    });
    const lives = useQueries({
        queries: servers.map((server) => ({
            ...apiQuery(client, monitoringContracts.getLiveServerUsage, { query: scope(server) }),
            refetchInterval: LIVE_REFRESH_MS,
            enabled: range === "live" && live.has(serverKey(server)),
        })),
    });
    const [shown, setShown] = useState<LiveState>({ range, seen: {}, points: {} });
    const next = liveAfter(shown, range, servers, lives);
    if (next) setShown(next);
    const livePoints = (next ?? shown).points;
    return useMemo(
        () =>
            servers.map((server, index) => {
                const key = serverKey(server);
                const history = stored[index];
                const points = history && (range === "live" ? mergeHistory(history, livePoints[key] ?? []) : history);
                return { key, name: server.name, points };
            }),
        [range, livePoints, servers, stored],
    );
}

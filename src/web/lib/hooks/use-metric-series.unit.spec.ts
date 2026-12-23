// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";

import { appendLivePoint, mergeHistory, useAppMetricSeries, useServerMetricSeries } from "./use-metric-series";

const NOW = Date.parse("2026-10-23T10:00:00Z");
const point = (at: number, value = 1) => ({ at, value });

it("appends a newer live point and drops what left the Live range", () => {
    const points = [point(NOW - 20 * 60_000), point(NOW - 60_000)];
    expect(appendLivePoint(points, point(NOW), NOW)).toEqual([point(NOW - 60_000), point(NOW)]);
    expect(appendLivePoint(points, point(NOW - 60_000, 5), NOW)).toEqual([point(NOW - 60_000)]);
    expect(appendLivePoint([], point(NOW), NOW)).toEqual([point(NOW)]);
});

it("keeps live points newer than the last stored one when history reloads", () => {
    expect(mergeHistory([point(1), point(2)], [point(2, 9), point(3)])).toEqual([point(1), point(2), point(3)]);
    expect(mergeHistory([], [point(3)])).toEqual([point(3)]);
});

describe("useAppMetricSeries", () => {
    const appPoint = (at: number) => ({
        at,
        cpuCores: 0.1,
        cpuCoresMax: 0.1,
        memoryBytes: 1,
        memoryBytesMax: 1,
        networkInBytesPerSecond: 0,
        networkOutBytesPerSecond: 0,
        replicas: 1,
        restarts: 0,
        volumeUsedBytes: null,
        requestsPerSecond: null,
        responses2xxPerSecond: null,
        responses3xxPerSecond: null,
        responses4xxPerSecond: null,
        responses5xxPerSecond: null,
        responseAvgSeconds: null,
        responseP95Seconds: null,
        rateLimitedPerSecond: null,
        blockedPerSecond: null,
    });
    const history = (at: number) => ({
        points: [appPoint(at)],
        markers: [{ at, label: "Deployed", result: "succeeded" }],
        alertLevels: { cpuPercent: 90, memoryPercent: 90, serverErrorsPercent: 5 },
    });

    it("follows stored history with the live points on the Live range, and keeps them when history reloads", async () => {
        const api = createTestApi();
        const now = Date.now();
        api.answer(appContracts.getAppMetrics, history(now - 60_000));
        api.answer(appContracts.getLiveAppMetrics, appPoint(now));
        const { result } = renderHook(() => useAppMetricSeries("live", "app-1"), { wrapper: api.wrapper });
        const times = () => result.current.series?.points.map(({ at }) => at);
        await waitFor(() => expect(times()).toEqual([now - 60_000, now]));
        expect(result.current.series?.markers).toHaveLength(1);
        await act(() =>
            api.queryClient.refetchQueries({ queryKey: keys.prefix(appContracts.getAppMetrics, { appId: "app-1" }) }),
        );
        expect(times()).toEqual([now - 60_000, now]);
    });

    it("says a first read failed, and marks a later failure stale over the points it has", async () => {
        const api = createTestApi();
        api.answer(appContracts.getAppMetrics, new ApiProblem(503, { title: "Offline", code: "compute_offline" }));
        const { result } = renderHook(() => useAppMetricSeries("24h", "app-1"), { wrapper: api.wrapper });
        await waitFor(() => expect(result.current.failed).toBeDefined());
        expect(result.current).toMatchObject({ series: undefined, stale: false });

        api.answer(appContracts.getAppMetrics, history(1));
        await act(() => result.current.retry());
        await waitFor(() => expect(result.current.series?.points).toHaveLength(1));
        expect(result.current.failed).toBeUndefined();

        api.answer(appContracts.getAppMetrics, new ApiProblem(503, { title: "Offline", code: "compute_offline" }));
        await act(() => result.current.retry());
        await waitFor(() => expect(result.current.stale).toBe(true));
        expect(result.current.failed).toBeUndefined();
        expect(result.current.series?.points).toHaveLength(1);
        // A stored range reads nothing live.
        expect(api.calls.every(({ contract }) => contract === appContracts.getAppMetrics)).toBe(true);
    });
});

describe("useServerMetricSeries", () => {
    const serverPoint = (at: number) => ({
        at,
        cpuCores: 1,
        cpuCoresMax: 1,
        cpuCapacity: 4,
        memoryBytes: 1,
        memoryBytesMax: 1,
        memoryCapacity: 8,
        diskUsedBytes: 1,
        diskCapacity: 10,
        networkInBytesPerSecond: 0,
        networkOutBytesPerSecond: 0,
    });

    it("reads stored history for the Servers in view and adds live points on the Live range", async () => {
        const api = createTestApi();
        const now = Date.now();
        api.answer(monitoringContracts.getServerSeries, { points: [serverPoint(now - 120_000)], markers: [] });
        let live = serverPoint(now - 1_000);
        api.answer(monitoringContracts.getLiveServerUsage, () => ({ point: live }));
        const { result } = renderHook(() => useServerMetricSeries("live", "c-1", "srv-1"), { wrapper: api.wrapper });
        await waitFor(() => expect(result.current.series?.points).toHaveLength(2));
        expect(api.calls.map(({ query }) => query)).toEqual(
            expect.arrayContaining([{ computeId: "c-1", serverName: "srv-1", range: "live" }]),
        );
        expect(result.current.stale).toBe(false);
        expect(result.current.now).toBeGreaterThan(0);

        live = serverPoint(now);
        await act(() => api.queryClient.refetchQueries({ queryKey: ["app", "monitoring", "live"] }));
        await waitFor(() =>
            expect(result.current.series?.points.map(({ at }) => at)).toEqual([now - 120_000, now - 1_000, now]),
        );
    });

    it("reads only history on a stored range, and marks a failed refresh stale", async () => {
        const api = createTestApi();
        let history: unknown = { points: [serverPoint(1)], markers: [] };
        api.answer(monitoringContracts.getServerSeries, () => history);
        const { result } = renderHook(() => useServerMetricSeries("24h"), { wrapper: api.wrapper });
        await waitFor(() => expect(result.current.series?.points).toHaveLength(1));
        expect(api.calls.every(({ contract }) => contract === monitoringContracts.getServerSeries)).toBe(true);

        history = new ApiProblem(503, { title: "Compute offline" });
        await act(() => api.queryClient.refetchQueries());
        await waitFor(() => expect(result.current.stale).toBe(true));
        expect(result.current.series?.points).toHaveLength(1);
    });
});

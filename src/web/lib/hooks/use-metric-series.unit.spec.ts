// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";

const mocks = vi.hoisted(() => ({ polls: [] as { fn: () => Promise<void>; intervalMs: number; enabled: boolean }[] }));
vi.mock("./use-serialized-polling", () => ({
    useSerializedPolling: (fn: () => Promise<void>, intervalMs: number, _immediate: boolean, enabled = true) => {
        mocks.polls.push({ fn, intervalMs, enabled });
    },
}));

import { appendLivePoint, mergeHistory, useMetricSeries, useServerMetricSeries } from "./use-metric-series";

const NOW = Date.parse("2026-10-23T10:00:00Z");
const point = (at: number, value = 1) => ({ at, value });
const lastPoll = (intervalMs: number) => mocks.polls.filter((poll) => poll.intervalMs === intervalMs).at(-1);

beforeEach(() => {
    mocks.polls.length = 0;
});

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

it("loads stored history, then adds live points every ten seconds on the Live range", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const loadSeries = vi.fn().mockResolvedValue({
        points: [point(NOW - 60_000)],
        markers: [{ at: NOW - 60_000, label: "Deployed", result: "succeeded" }],
    });
    const loadLive = vi.fn().mockResolvedValue(point(NOW + 5_000));
    const { result } = renderHook(() => useMetricSeries("live", loadSeries, loadLive));
    expect(result.current.series).toBeUndefined();
    expect(lastPoll(10_000)?.enabled).toBe(true);

    // A live point before history arrived has nothing to join.
    await act(() => lastPoll(10_000)?.fn());
    expect(result.current.series).toBeUndefined();

    await act(() => lastPoll(60_000)?.fn());
    expect(loadSeries).toHaveBeenCalledWith("live");
    vi.setSystemTime(NOW + 5_000);
    await act(() => lastPoll(10_000)?.fn());
    expect(result.current.series?.points).toEqual([point(NOW - 60_000), point(NOW + 5_000)]);
    expect(result.current.series?.markers).toHaveLength(1);
    expect(result.current.now).toBe(NOW + 5_000);

    // History reloads keep the live points it does not cover yet.
    await act(() => lastPoll(60_000)?.fn());
    expect(result.current.series?.points).toEqual([point(NOW - 60_000), point(NOW + 5_000)]);
    vi.useRealTimers();
});

it("polls only history on stored ranges and marks failed refreshes stale", async () => {
    const loadSeries = vi
        .fn()
        .mockResolvedValueOnce({ points: [point(1)], markers: [] })
        .mockRejectedValueOnce(new Error("unreachable"))
        .mockResolvedValueOnce(undefined);
    const loadLive = vi.fn().mockRejectedValue(new Error("unreachable"));
    const { result } = renderHook(() => useMetricSeries("24h", loadSeries, loadLive));
    expect(lastPoll(10_000)?.enabled).toBe(false);
    await act(() => lastPoll(60_000)?.fn());
    expect(result.current).toMatchObject({ stale: false, series: { points: [point(1)] } });
    await act(() => lastPoll(60_000)?.fn());
    expect(result.current).toMatchObject({ stale: true, series: { points: [point(1)] } });
    await act(() => lastPoll(60_000)?.fn());
    expect(result.current.stale).toBe(true);
    await act(() => lastPoll(10_000)?.fn());
    expect(loadLive).toHaveBeenCalledOnce();
    expect(result.current.stale).toBe(true);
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

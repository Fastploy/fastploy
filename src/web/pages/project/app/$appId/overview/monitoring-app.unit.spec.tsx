import { act, cleanup, fireEvent, render as renderUi, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppMetricPoint } from "@/shared/model/metrics.model";
import { DEFAULT_TRAFFIC_SETTINGS } from "@/shared/model/traffic-protection.model";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { replicaSummary } from "@/web/lib/utils/app-replicas.utils";

const mocks = vi.hoisted(() => ({
    useMetricSeries: vi.fn(),
    card: vi.fn((props: { title: string; headline?: string; detail?: string; points?: unknown[] }) => (
        <section aria-label={props.title}>
            {props.headline} · {props.detail} · {props.points?.length ?? "loading"}
        </section>
    )),
}));
vi.mock("@/web/lib/hooks/use-metric-series", () => ({ useMetricSeries: mocks.useMetricSeries }));
vi.mock("@/web/components/custom/metric-chart-card", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/web/components/custom/metric-chart-card")>()),
    MetricChartCard: mocks.card,
}));

import MonitoringTab from "./monitoring-app";

let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: api.wrapper });
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.getAppCloudflareTraffic, { state: "none" });
});
afterEach(() => {
    cleanup();
    useAppStatus.setState({ appStatus: new Map(), isLoading: true });
});

const liveStatus = (readyReplicas: number, replicas = 2, deploymentStatus = "DEPLOYED") =>
    useAppStatus.getState().setAppStatus([
        {
            appId: "app-1",
            appName: "web",
            projectId: "project-1",
            projectName: "Shop",
            environmentId: "env-1",
            deploymentStatus,
            hasDeployment: true,
            replicas,
            readyReplicas,
        } as Parameters<ReturnType<typeof useAppStatus.getState>["setAppStatus"]>[0][number],
    ]);

const point = (overrides: Partial<AppMetricPoint> = {}): AppMetricPoint => ({
    at: 1000,
    cpuCores: 0.25,
    cpuCoresMax: 0.25,
    memoryBytes: 256 * 1024 ** 2,
    memoryBytesMax: 256 * 1024 ** 2,
    networkInBytesPerSecond: 1024,
    networkOutBytesPerSecond: 2048,
    replicas: 2,
    restarts: 0,
    volumeUsedBytes: null,
    requestsPerSecond: 1,
    responses2xxPerSecond: 0.9,
    responses3xxPerSecond: 0,
    responses4xxPerSecond: 0,
    responses5xxPerSecond: 0.1,
    responseAvgSeconds: 0.1,
    responseP95Seconds: 0.3,
    rateLimitedPerSecond: 0,
    blockedPerSecond: 0,
    ...overrides,
});

const app = (overrides: Partial<AppExtendedModel> = {}) =>
    ({
        id: "app-1",
        appType: "APP",
        cpuLimit: 500,
        memoryLimit: 512,
        ...DEFAULT_TRAFFIC_SETTINGS,
        ...overrides,
    }) as AppExtendedModel;

it("charts the App's usage, limits, traffic and Replicas over the picked range", async () => {
    mocks.useMetricSeries.mockReturnValue({
        series: {
            points: [point({ restarts: 1 }), point({ at: 2000, restarts: 2, volumeUsedBytes: 1024 ** 3 })],
            markers: [],
        },
        stale: false,
        now: 3000,
    });
    act(() => liveStatus(2));
    render(<MonitoringTab app={app()} />);
    // Usage is both Replicas together, so the line is both Replicas' limits.
    expect(screen.getByLabelText("CPU").textContent).toBe("0.25 cores · Limit 0.5 cores per Replica · 2");
    expect(screen.getByLabelText("Memory").textContent).toBe("256 MB · Limit 512 MB per Replica · 2");
    expect(screen.getByLabelText("Requests").textContent).toBe("60/min · 10% server errors in this range · 2");
    expect(screen.getByLabelText("Response time").textContent).toBe("300 ms · 95th percentile; average below it · 2");
    expect(screen.getByLabelText("Network").textContent).toBe("1 KB/s in · 2 KB/s out · 2");
    expect(screen.getByLabelText("Replicas").textContent).toBe("2 of 2 ready · 3 restarts in this range · 2");
    expect(screen.getByLabelText("Volume").textContent).toBe("1 GB · Used by the App's Volumes · 2");
    expect(mocks.card).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Memory", limit: { value: 1024 * 1024 ** 2, label: "Limit × 2" } }),
        undefined,
    );

    expect(mocks.useMetricSeries.mock.lastCall?.[0]).toBe("1h");
    fireEvent.click(screen.getByRole("radio", { name: "7d" }));
    expect(mocks.useMetricSeries.mock.lastCall?.[0]).toBe("7d");
    const [, loadSeries, loadLive] = mocks.useMetricSeries.mock.lastCall ?? [];
    api.answer(appContracts.getAppMetrics, { points: [point()], markers: [] });
    api.answer(appContracts.getLiveAppMetrics, null);
    expect((await loadSeries("7d")).points).toHaveLength(1);
    expect(await loadLive()).toBeNull();
    const metrics = api.calls.filter(({ contract }) => contract !== appContracts.getAppCloudflareTraffic);
    expect(metrics.map(({ params, query }) => ({ params, query }))).toEqual([
        { params: { appId: "app-1" }, query: { range: "7d" } },
        { params: { appId: "app-1" }, query: {} },
    ]);
    // Cloudflare's traffic follows the range picked.
    expect(
        api.calls.filter(({ contract }) => contract === appContracts.getAppCloudflareTraffic).map(({ query }) => query),
    ).toContainEqual({ range: "7d" });
});

it("draws no traffic it did not measure, and no web charts for a database", () => {
    mocks.useMetricSeries.mockReturnValue({
        series: {
            points: [point({ requestsPerSecond: null, responseP95Seconds: null, restarts: 1 })],
            markers: [],
        },
        stale: false,
        now: 3000,
    });
    act(() => liveStatus(2));
    render(<MonitoringTab app={app({ cpuLimit: null, memoryLimit: null })} />);
    expect(screen.getByLabelText("CPU").textContent).toBe("0.25 cores · No limit · 1");
    expect(screen.getByLabelText("Requests").textContent).toBe(" ·  · 0");
    expect(screen.getByLabelText("Replicas").textContent).toBe("2 of 2 ready · 1 restart in this range · 1");
    expect(screen.queryByLabelText("Volume")).toBeNull();
    cleanup();

    // The count ready now needs no chart points.
    mocks.useMetricSeries.mockReturnValue({ series: undefined, stale: false, now: 0 });
    render(<MonitoringTab app={app({ appType: "POSTGRES" })} />);
    expect(screen.queryByLabelText("Requests")).toBeNull();
    expect(screen.getByLabelText("Memory").textContent).toBe(" · Limit 512 MB · loading");
    expect(screen.getByLabelText("Replicas").textContent).toBe("2 of 2 ready · No restarts in this range · loading");
});

it("shows the requests traffic protection refused while it is on, or while the range still has some", () => {
    const points = [
        point({ at: 0, rateLimitedPerSecond: 0.5, blockedPerSecond: 0.1 }),
        point({ at: 60_000, blockedPerSecond: 0.05 }),
    ];
    mocks.useMetricSeries.mockReturnValue({ series: { points, markers: [] }, stale: false, now: 120_000 });
    render(<MonitoringTab app={app()} />);
    // Turned off since, but the range still holds what it refused: 30 + 6 + 3 over two minutes.
    expect(screen.getByLabelText("Refused requests").textContent).toBe(
        "39 in this range · Answered by traffic protection before they reached the App · 2",
    );
    cleanup();

    mocks.useMetricSeries.mockReturnValue({ series: { points: [point()], markers: [] }, stale: false, now: 3000 });
    render(<MonitoringTab app={app()} />);
    expect(screen.queryByLabelText("Refused requests")).toBeNull();
    cleanup();

    render(<MonitoringTab app={app({ allowedAddresses: ["203.0.113.7"] })} />);
    expect(screen.getByLabelText("Refused requests").textContent).toMatch(/^0 in this range/);
});

it("counts the Replicas ready now from the live status, never from the last point a minute ago", () => {
    // The minute's sample still counts one Replica, where the second is ready since.
    mocks.useMetricSeries.mockReturnValue({
        series: { points: [point({ replicas: 1 })], markers: [] },
        stale: false,
        now: 2000,
    });
    render(<MonitoringTab app={app()} />);
    expect(screen.getByLabelText("Replicas").textContent).toBe(" · No restarts in this range · 1");
    act(() => liveStatus(2));
    expect(screen.getByLabelText("Replicas").textContent).toBe("2 of 2 ready · No restarts in this range · 1");
    act(() => liveStatus(1, 3));
    expect(screen.getByLabelText("Replicas").textContent).toBe("1 of 3 ready · No restarts in this range · 1");
    act(() => liveStatus(0, 0, "SHUTDOWN"));
    expect(screen.getByLabelText("Replicas").textContent).toBe("Stopped · No restarts in this range · 1");
    act(() => liveStatus(0, 2, "UNKNOWN"));
    expect(screen.getByLabelText("Replicas").textContent).toBe("Unknown · No restarts in this range · 1");
    // A stopped App on a Compute that can't be reached, as the Overview's count reads it.
    act(() => liveStatus(0, 0, "UNKNOWN"));
    const stopped = useAppStatus.getState().appStatus.get("app-1");
    expect(replicaSummary(stopped, true)).toBe("Stopped");
    expect(screen.getByLabelText("Replicas").textContent).toBe("Stopped · No restarts in this range · 1");
});

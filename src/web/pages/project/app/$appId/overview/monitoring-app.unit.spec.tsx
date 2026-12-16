import { act, cleanup, fireEvent, render as renderUi, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppMetricPoint } from "@/shared/model/metrics.model";
import { DEFAULT_TRAFFIC_SETTINGS } from "@/shared/model/traffic-protection.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { replicaSummary } from "@/web/lib/utils/app-replicas.utils";

const mocks = vi.hoisted(() => ({
    useMetricSeries: vi.fn(),
    card: vi.fn((props: { title: string; headline?: string; detail?: string; points?: unknown[] }) => (
        <section aria-label={props.title}>
            {props.headline} · {props.detail} · {props.points?.length ?? "loading"}
        </section>
    )),
    body: vi.fn((props: { series: { key: string }[]; points?: unknown[] }) => (
        <div data-testid="chart">
            {props.series.map(({ key }) => key).join(", ")} · {props.points?.length ?? "loading"}
        </div>
    )),
}));
vi.mock("@/web/lib/hooks/use-metric-series", () => ({ useMetricSeries: mocks.useMetricSeries }));
vi.mock("@/web/components/custom/metric-chart-card", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/web/components/custom/metric-chart-card")>()),
    MetricChartCard: mocks.card,
    MetricChartBody: mocks.body,
}));

import MonitoringTab from "./monitoring-app";

let api = createTestApi();
const render = (ui: ReactElement) =>
    renderUi(ui, {
        wrapper: ({ children }) => (
            <TooltipProvider>
                <api.wrapper>{children}</api.wrapper>
            </TooltipProvider>
        ),
    });

const tileButton = (label: string) =>
    screen.getAllByRole("button").find((candidate) => candidate.querySelector(".stat-label")?.textContent === label);
/** A Usage tile's value and the line under it, as "value · line"; undefined when the strip has no such tile. */
const tile = (label: string) => {
    const button = tileButton(label);
    if (!button) return undefined;
    return `${button.querySelector(".stat-value")?.textContent} · ${button.querySelector(".stat-ctx")?.textContent ?? ""}`;
};
const pick = (label: string) => fireEvent.click(tileButton(label) ?? document.body);
const chart = () => screen.getByTestId("chart").textContent;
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
        appVolumes: [],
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
    render(<MonitoringTab app={app({ appVolumes: [{ id: "v-1" }] as AppExtendedModel["appVolumes"] })} />);
    expect(screen.getByRole("heading", { name: "Usage" })).toBeTruthy();
    // Usage is both Replicas together, so the line is both Replicas' limits.
    expect(tile("CPU")).toBe("0.25 cores · Limit 0.5 cores per Replica");
    expect(tile("Memory")).toBe("256 MB · Limit 512 MB per Replica");
    expect(tile("Requests")).toBe("60/min · 10% server errors in this range");
    expect(tile("Response time")).toBe("300 ms · 95th percentile; average below it");
    expect(tile("Network")).toBe("1 KB/s in · 2 KB/s out");
    expect(tile("Replicas")).toBe("2 of 2 ready · 3 restarts in this range");
    expect(tile("Volume")).toBe("1 GB · Used by the App's Volumes");
    // In the design's order, and the first tile is the chart until another is picked.
    expect(
        screen.getAllByRole("button").flatMap((button) => button.querySelector(".stat-label")?.textContent ?? []),
    ).toEqual(["CPU", "Memory", "Requests", "Response time", "Network", "Replicas", "Volume"]);
    expect(chart()).toBe("cpuCores · 2");
    pick("Memory");
    expect(chart()).toBe("memoryBytes · 2");
    expect(mocks.body).toHaveBeenLastCalledWith(
        expect.objectContaining({ limit: { value: 1024 * 1024 ** 2, label: "Limit × 2" } }),
        undefined,
    );
    pick("Requests");
    expect(chart()).toBe(
        "responses2xxPerSecond, responses3xxPerSecond, responses4xxPerSecond, responses5xxPerSecond · 2",
    );
    expect(screen.getByRole("button", { pressed: true }).textContent).toContain("Requests");

    expect(mocks.useMetricSeries.mock.lastCall?.[0]).toBe("1h");
    fireEvent.click(screen.getByRole("radio", { name: "7d" }));
    expect(mocks.useMetricSeries.mock.lastCall?.[0]).toBe("7d");
    // The tile picked stays picked over another range.
    expect(chart()).toMatch(/^responses2xxPerSecond/);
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
    expect(tile("CPU")).toBe("0.25 cores · No limit");
    expect(tile("Requests")).toBe("— · ");
    pick("Requests");
    expect(chart()).toMatch(/ · 0$/);
    expect(tile("Replicas")).toBe("2 of 2 ready · 1 restart in this range");
    expect(tile("Volume")).toBeUndefined();
    cleanup();

    // The count ready now needs no chart points.
    mocks.useMetricSeries.mockReturnValue({ series: undefined, stale: false, now: 0 });
    render(<MonitoringTab app={app({ appType: "POSTGRES" })} />);
    expect(tile("Requests")).toBeUndefined();
    expect(tile("Memory")).toBe(" · Limit 512 MB");
    expect(tile("Replicas")).toBe("2 of 2 ready · No restarts in this range");
    expect(chart()).toBe("cpuCores · loading");
});

it("shows the requests traffic protection refused while it is on, or while the range still has some", () => {
    const points = [
        point({ at: 0, rateLimitedPerSecond: 0.5, blockedPerSecond: 0.1 }),
        point({ at: 60_000, blockedPerSecond: 0.05 }),
    ];
    mocks.useMetricSeries.mockReturnValue({ series: { points, markers: [] }, stale: false, now: 120_000 });
    render(<MonitoringTab app={app()} />);
    // Turned off since, but the range still holds what it refused: 30 + 6 + 3 over two minutes.
    const refused = screen.getByRole("region", { name: "Refused requests" });
    expect(within(refused).getByText("39 in this range")).toBeTruthy();
    expect(within(refused).getByText("Rate limited (429) 30")).toBeTruthy();
    expect(within(refused).getByText("Address not allowed (403) 9")).toBeTruthy();
    cleanup();

    mocks.useMetricSeries.mockReturnValue({ series: { points: [point()], markers: [] }, stale: false, now: 3000 });
    render(<MonitoringTab app={app()} />);
    expect(screen.queryByRole("region", { name: "Refused requests" })).toBeNull();
    cleanup();

    render(<MonitoringTab app={app({ allowedAddresses: ["203.0.113.7"] })} />);
    expect(within(screen.getByRole("region", { name: "Refused requests" })).getByText("0 in this range")).toBeTruthy();
});

it("says what the Deployment lines mean once the range has any, and keeps a Volume's tile while points load", () => {
    mocks.useMetricSeries.mockReturnValue({
        series: { points: [point()], markers: [{ at: 1000, label: "a3f9c21", failed: true }] },
        stale: false,
        now: 3000,
    });
    render(<MonitoringTab app={app()} />);
    const legend = screen.getByRole("region", { name: "CPU chart" });
    expect(within(legend).getByText("Deployments")).toBeTruthy();
    expect(within(legend).getByText("Succeeded")).toBeTruthy();
    expect(within(legend).getByText("Failed")).toBeTruthy();
    cleanup();

    mocks.useMetricSeries.mockReturnValue({ series: undefined, stale: false, now: 0 });
    render(<MonitoringTab app={app({ appVolumes: [{ id: "v-1" }] as AppExtendedModel["appVolumes"] })} />);
    expect(tile("Volume")).toBe(" · Used by the App's Volumes");
});

it("counts the Replicas ready now from the live status, never from the last point a minute ago", () => {
    // The minute's sample still counts one Replica, where the second is ready since.
    mocks.useMetricSeries.mockReturnValue({
        series: { points: [point({ replicas: 1 })], markers: [] },
        stale: false,
        now: 2000,
    });
    render(<MonitoringTab app={app()} />);
    expect(tile("Replicas")).toBe("— · No restarts in this range");
    act(() => liveStatus(2));
    expect(tile("Replicas")).toBe("2 of 2 ready · No restarts in this range");
    act(() => liveStatus(1, 3));
    expect(tile("Replicas")).toBe("1 of 3 ready · No restarts in this range");
    act(() => liveStatus(0, 0, "SHUTDOWN"));
    expect(tile("Replicas")).toBe("Stopped · No restarts in this range");
    act(() => liveStatus(0, 2, "UNKNOWN"));
    expect(tile("Replicas")).toBe("Unknown · No restarts in this range");
    // A stopped App on a Compute that can't be reached, as the Overview's count reads it.
    act(() => liveStatus(0, 0, "UNKNOWN"));
    const stopped = useAppStatus.getState().appStatus.get("app-1");
    expect(replicaSummary(stopped, true)).toBe("Stopped");
    expect(tile("Replicas")).toBe("Stopped · No restarts in this range");
});

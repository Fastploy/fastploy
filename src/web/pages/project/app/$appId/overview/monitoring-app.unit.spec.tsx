import { act, cleanup, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppMetricPoint } from "@/shared/model/metrics.model";
import { DEFAULT_TRAFFIC_SETTINGS } from "@/shared/model/traffic-protection.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({
    openTab: vi.fn(),
    cloudflare: vi.fn((_props: { range: string }) => null),
    body: vi.fn((props: { series: { key: string }[]; points?: unknown[] }) => (
        <div data-testid="chart">
            {props.series.map(({ key }) => key).join(", ")} · {props.points?.length ?? "loading"}
        </div>
    )),
}));
vi.mock("@/web/lib/hooks/use-tab-navigation", () => ({ useTabNavigation: () => ["overview", mocks.openTab] }));
vi.mock("./cloudflare-traffic-card", () => ({ CloudflareTrafficCard: mocks.cloudflare }));
vi.mock("@/web/components/custom/metric-chart-card", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/web/components/custom/metric-chart-card")>()),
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
const labels = () =>
    screen.getAllByRole("button").flatMap((button) => button.querySelector(".stat-label")?.textContent ?? []);
const pick = (label: string) => fireEvent.click(tileButton(label) ?? document.body);
const chart = () => screen.getByTestId("chart").textContent;
const chartProps = () => mocks.body.mock.lastCall?.[0] as unknown as Record<string, unknown>;
beforeEach(() => {
    api = createTestApi();
    mocks.body.mockClear();
    mocks.cloudflare.mockClear();
});
afterEach(cleanup);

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
    requestsPerSecond: 42,
    responses2xxPerSecond: 41.958,
    responses3xxPerSecond: 0,
    responses4xxPerSecond: 0,
    responses5xxPerSecond: 0.042,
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

const LEVELS = { cpuPercent: 90, memoryPercent: 90, serverErrorsPercent: 5 };
const usage = (points: AppMetricPoint[], extra: Record<string, unknown> = {}) => ({
    points,
    markers: [],
    alertLevels: LEVELS,
    ...extra,
});
/** The tab once its first range has loaded. */
async function open(shown: AppExtendedModel, answer: unknown) {
    api = createTestApi();
    api.answer(appContracts.getAppMetrics, answer);
    render(<MonitoringTab app={shown} />);
    await waitFor(() => expect(screen.getAllByTestId("chart")[0]?.textContent).not.toContain("loading"));
}

it("puts an App's CPU, memory, requests and 5xx in one row, and charts the tile picked over the range", async () => {
    await open(app(), usage([point({ cpuCores: 0.1 }), point({ at: 2000 })]));
    expect(screen.getByRole("heading", { name: "Usage" })).toBeTruthy();
    expect(labels()).toEqual(["CPU", "Memory", "Requests", "5xx"]);
    // Two Replicas of 0.5 CPU each, together using 0.25.
    expect(tile("CPU")).toBe("25% · ");
    expect(tile("Memory")).toBe("256MB · ");
    expect(tile("Requests")).toBe("42/s · ");
    expect(tile("5xx")).toBe("0.1% · ");
    expect(chart()).toBe("cpuPercent · 2");
    expect(chartProps()).toMatchObject({ maxValue: 100, threshold: { value: 90, label: "Alert at 90%" } });
    pick("Memory");
    expect(chart()).toBe("memoryBytes · 2");
    // The axis ends at what both Replicas may use together, and the Alert opens at 90% of it.
    expect(chartProps()).toMatchObject({
        maxValue: 1024 * 1024 ** 2,
        threshold: { value: 0.9 * 1024 * 1024 ** 2, label: "Alert at 90%" },
    });
    pick("5xx");
    expect(chart()).toBe("errorPercent · 2");
    expect(chartProps()).toMatchObject({ threshold: { value: 5, label: "Alert at 5%" } });
    expect(screen.getByRole("button", { pressed: true }).textContent).toContain("5xx");

    // Cloudflare's traffic follows the range picked, which the charts reach once it is in.
    let answer: (usage: unknown) => void = () => undefined;
    api.answer(appContracts.getAppMetrics, () => new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("radio", { name: "7d" }));
    expect(mocks.cloudflare.mock.lastCall?.[0]).toMatchObject({ appId: "app-1", range: "7d" });
    expect(await screen.findByText("Loading 7d")).toBeTruthy();
    expect(chart()).toBe("errorPercent · 2");
    expect(chartProps()).toMatchObject({ range: "1h", loading: true });
    await act(async () => answer(usage([point()])));
    // The tile picked stays picked over another range.
    await waitFor(() => expect(chart()).toBe("errorPercent · 1"));
    expect(chartProps()).toMatchObject({ range: "7d", loading: false });

    // A range read before shows at once.
    fireEvent.click(screen.getByRole("radio", { name: "1h" }));
    expect(chart()).toBe("errorPercent · 2");
});

it("says why usage couldn't load in place of the chart, and reads it again", async () => {
    api = createTestApi();
    api.answer(appContracts.getAppMetrics, new ApiProblem(409, { title: "No usage" }));
    render(<MonitoringTab app={app()} />);
    expect(await screen.findByText("No usage")).toBeTruthy();
    expect(tile("CPU")).toBe("— · ");
    api.answer(appContracts.getAppMetrics, usage([point()]));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByTestId("chart").textContent).toBe("cpuPercent · 1"));
});

it("draws cores without a CPU limit, no Alert line for a rule turned off, and no traffic it did not measure", async () => {
    await open(
        app({ cpuLimit: null }),
        usage([point({ requestsPerSecond: null, responses5xxPerSecond: null })], {
            alertLevels: { cpuPercent: 90, memoryPercent: null, serverErrorsPercent: null },
        }),
    );
    expect(tile("CPU")).toBe("0.25CPU · ");
    expect(chart()).toBe("cpuCores · 1");
    expect(chartProps().threshold).toBeUndefined();
    pick("Memory");
    expect(chartProps().threshold).toBeUndefined();
    expect(tile("Requests")).toBe("— · ");
    expect(tile("5xx")).toBe("— · ");
    pick("5xx");
    expect(chartProps().threshold).toBeUndefined();
});

it("gives a database CPU, memory and its Volume, each against what it may use", async () => {
    const volume = { id: "v-1", size: 20 * 1024, stackVolumeName: "pg-data" };
    await open(
        app({
            appType: "POSTGRES",
            cpuLimit: 1000,
            memoryLimit: 2048,
            appVolumes: [volume] as AppExtendedModel["appVolumes"],
        }),
        usage([point({ replicas: 1, volumeUsedBytes: 4 * 1024 ** 3 })]),
    );
    expect(labels()).toEqual(["CPU", "Memory", "Volume"]);
    expect(tile("CPU")).toBe("25% · of 1 CPU");
    expect(tile("Memory")).toBe("256MB · of 2 GB");
    expect(tile("Volume")).toBe("4GB · of 20 GB · pg-data");
    expect(screen.queryByRole("region", { name: "Refused requests" })).toBeNull();
    expect(mocks.cloudflare).not.toHaveBeenCalled();
    cleanup();

    // A tile waits for its value while the points load.
    api = createTestApi();
    api.answer(appContracts.getAppMetrics, new Promise(() => undefined));
    render(<MonitoringTab app={app({ appType: "POSTGRES" })} />);
    expect(labels()).toEqual(["CPU", "Memory"]);
    expect(chart()).toBe("cpuPercent · loading");
});

it("shows the requests traffic protection refused while it is on, or while the range still has some", async () => {
    const points = [
        point({ at: 0, rateLimitedPerSecond: 0.5, blockedPerSecond: 0.1 }),
        point({ at: 60_000, blockedPerSecond: 0.05 }),
    ];
    await open(app(), usage(points));
    // Turned off since, but the range still holds what it refused: 30 + 6 + 3 over two minutes.
    const refused = screen.getByRole("region", { name: "Refused requests" });
    expect(within(refused).getByText("30")).toBeTruthy();
    expect(within(refused).getByText("9")).toBeTruthy();
    expect(within(refused).getByText("Rate limited (429)")).toBeTruthy();
    fireEvent.click(within(refused).getByRole("button", { name: "Traffic protection" }));
    expect(mocks.openTab).toHaveBeenCalledWith("settings", "access");
    cleanup();

    await open(app(), usage([point()]));
    expect(screen.queryByRole("region", { name: "Refused requests" })).toBeNull();
    cleanup();

    await open(app({ allowedAddresses: ["203.0.113.7"] }), usage([point()]));
    expect(within(screen.getByRole("region", { name: "Refused requests" })).getAllByText("0")).toHaveLength(2);
});

it("says what the Deployment marks and the Alert line mean once the chart has any", async () => {
    await open(app(), usage([point()], { markers: [{ at: 1000, label: "a3f9c21", result: "failed" }] }));
    const legend = screen.getByRole("region", { name: "CPU chart" });
    expect(within(legend).getByText("Deployments")).toBeTruthy();
    expect(within(legend).getByText("Succeeded")).toBeTruthy();
    expect(within(legend).getByText("Failed")).toBeTruthy();
    expect(within(legend).getByText("Deploying")).toBeTruthy();
    expect(within(legend).getByText("Alert at 90%")).toBeTruthy();
    pick("Requests");
    // Requests have no Alert rule; the marks still explain themselves.
    expect(within(screen.getByRole("region", { name: "Requests chart" })).queryByText(/Alert at/)).toBeNull();
    cleanup();

    await open(app({ cpuLimit: null }), usage([point()]));
    expect(within(screen.getByRole("region", { name: "CPU chart" })).queryByText("Deployments")).toBeNull();
});

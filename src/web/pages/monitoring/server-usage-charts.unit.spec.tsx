import { cleanup, render, screen } from "@testing-library/react";
import type { ServerMetricPoint } from "@/shared/model/metrics.model";

const mocks = vi.hoisted(() => ({
    useServerMetricSeries: vi.fn(),
    card: vi.fn((props: { title: string; headline?: string; detail?: string }) => (
        <section aria-label={props.title}>
            {props.headline} · {props.detail}
        </section>
    )),
}));
vi.mock("@/web/lib/hooks/use-metric-series", () => ({ useServerMetricSeries: mocks.useServerMetricSeries }));
vi.mock("@/web/components/custom/metric-chart-card", () => ({ MetricChartCard: mocks.card }));

import { serverChartRows } from "./server-usage.utils";
import ServerUsageCharts from "./server-usage-charts";

afterEach(cleanup);

const point: ServerMetricPoint = {
    at: 1000,
    cpuCores: 1,
    cpuCoresMax: 2,
    cpuCapacity: 4,
    memoryBytes: 2 * 1024 ** 3,
    memoryBytesMax: 2 * 1024 ** 3,
    memoryCapacity: 8 * 1024 ** 3,
    diskUsedBytes: 30 * 1024 ** 3,
    diskCapacity: 0,
    networkInBytesPerSecond: 2048,
    networkOutBytesPerSecond: 1024,
};

it("draws each point as shares of capacity", () => {
    expect(serverChartRows([point])).toEqual([
        { at: 1000, cpu: 25, memory: 25, disk: 0, networkIn: 2048, networkOut: 1024 },
    ]);
});

it("loads the Servers in view and leads each chart with the latest numbers", () => {
    mocks.useServerMetricSeries.mockReturnValue({ series: { points: [point], markers: [] }, stale: true, now: 5000 });
    render(<ServerUsageCharts range="24h" computeId="c-1" serverName="srv-1" />);
    expect(screen.getByLabelText("CPU").textContent).toBe("25% · 1 of 4 cores");
    expect(screen.getByLabelText("Memory").textContent).toBe("25% · 2 GB of 8 GB");
    expect(screen.getByLabelText("Network").textContent).toBe("2 KB/s in · 1 KB/s out");
    expect(screen.getByLabelText("Disk").textContent).toBe("0% · 30 GB of 0 B");
    expect(screen.getByRole("status").textContent).toBe("Couldn't refresh");
    expect(mocks.useServerMetricSeries).toHaveBeenLastCalledWith("24h", "c-1", "srv-1");
});

it("shows charts loading before the first points arrive", () => {
    mocks.useServerMetricSeries.mockReturnValue({ series: undefined, stale: false, now: 0 });
    render(<ServerUsageCharts range="1h" />);
    expect(mocks.card).toHaveBeenLastCalledWith(
        expect.objectContaining({ points: undefined, headline: undefined }),
        undefined,
    );
    expect(screen.queryByRole("status")).toBeNull();
});

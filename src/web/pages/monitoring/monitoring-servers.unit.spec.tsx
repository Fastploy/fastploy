import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import type { ComputeServerResourceModel } from "@/shared/model/compute-server-resource.model";
import type { MetricRange } from "@/shared/model/metrics.model";

const mocks = vi.hoisted(() => ({
    charts: vi.fn(() => null),
    table: vi.fn(() => null),
}));
vi.mock("./server-resources-table", () => ({ default: mocks.table }));
vi.mock("./server-usage-charts", () => ({ default: mocks.charts }));

import ResourcesNodes from "./monitoring-servers";

const server = (cpuUsage: number): ComputeServerResourceModel => ({
    name: "srv-1",
    computeId: "c-1",
    computeName: "Primary",
    cpuUsage,
    cpuCapacity: 4,
    ramUsage: 3 * 1024 ** 3,
    ramCapacity: 8 * 1024 ** 3,
    diskUsageAbsolut: 10 * 1024 ** 3,
    diskUsageCapacity: 100 * 1024 ** 3,
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

/** The Servers section with their usage answering `usage`, once it loaded. */
async function renderServers(
    usage: unknown,
    props: { selectedComputeId?: string; unreachable?: string; range?: MetricRange } = {},
) {
    const api = createTestApi();
    api.answer(monitoringContracts.getServerUsage, usage);
    render(<ResourcesNodes range="1h" {...props} />, { wrapper: api.wrapper });
    await waitFor(() => expect(api.queryClient.isFetching()).toBe(0));
    return api;
}

it("shows usage over the chosen range above the Servers as they are now", async () => {
    let usage = [server(1)];
    const api = await renderServers(() => usage, { selectedComputeId: "c-1", range: "24h" });
    expect(api.calls.at(-1)?.query).toEqual({ computeId: "c-1" });
    expect(mocks.charts).toHaveBeenCalledWith(expect.objectContaining({ range: "24h", computeId: "c-1" }), undefined);
    expect(mocks.table).toHaveBeenLastCalledWith(expect.objectContaining({ nodes: [server(1)] }), undefined);

    usage = [server(2)];
    await act(() => api.queryClient.refetchQueries());
    await waitFor(() =>
        expect(mocks.table).toHaveBeenLastCalledWith(expect.objectContaining({ nodes: [server(2)] }), undefined),
    );
});

it("keeps the last numbers when a refresh fails", async () => {
    let usage: unknown = [server(1)];
    const api = await renderServers(() => usage);
    usage = new ApiProblem(503, { title: "Compute offline" });
    await act(() => api.queryClient.refetchQueries());
    expect(mocks.table).toHaveBeenLastCalledWith(expect.objectContaining({ nodes: [server(1)] }), undefined);
});

it("names an empty selection by what is selected", async () => {
    await renderServers([], { selectedComputeId: "c-1" });
    expect(screen.getByText("No Servers on this Compute")).toBeTruthy();
    cleanup();
    await renderServers([]);
    expect(screen.getByText("No Servers yet")).toBeTruthy();
    cleanup();
    await renderServers([], { unreachable: "Can't reach Edge" });
    expect(screen.getByRole("heading", { name: "Servers" })).toBeTruthy();
    expect(screen.getByText("Can't reach Edge")).toBeTruthy();
    expect(screen.getByText("Usage shows once it's back.")).toBeTruthy();
});

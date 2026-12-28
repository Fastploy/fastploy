import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { OutputOf } from "@/shared/api/client";
import type { computeContracts } from "@/shared/contracts/app/compute";
import { TooltipProvider } from "@/web/components/ui/tooltip";

vi.mock("../use-server-param", () => ({ useServerParam: () => [undefined, () => {}] }));
vi.mock("./compute-servers", () => ({
    default: ({ servers }: { servers: { name: string }[] }) => (
        <p>Servers: {servers.map(({ name }) => name).join(",")}</p>
    ),
}));

import ComputeOverviewTab from "./compute-overview-tab";

type ComputePage = OutputOf<typeof computeContracts.getCompute>;

const GB = 1024 ** 3;

function server(name: string, connected = true, diskUsed = 40) {
    return {
        name,
        connected,
        lost: false,
        forgettable: false,
        os: "ubuntu 26.04",
        architecture: "amd64",
        cpuMillis: 4000,
        memoryBytes: 8 * GB,
        ip: "10.0.0.1",
        kernelVersion: "7.0",
        containerdVersion: "2.4.3",
        runtimeHealthy: true,
        memoryOk: true,
        diskOk: true,
        pidOk: true,
        firewallOk: true,
        schedulable: true,
        roles: ["general" as const, "ingress" as const],
        resources: {
            name,
            cpuUsage: 1,
            cpuCapacity: 4,
            ramUsage: 2 * GB,
            ramCapacity: 8 * GB,
            diskUsageAbsolut: diskUsed * GB,
            diskUsageCapacity: 100 * GB,
        },
    };
}

const page = (overrides: Partial<ComputePage> = {}): ComputePage => ({
    compute: { id: "compute-1", name: "Frankfurt", status: "READY" },
    servers: [server("fra-1", true, 41), server("fra-2", true, 63)],
    shortestRoom: null,
    lifecycleNodes: [],
    environmentCount: 2,
    appCount: 5,
    projects: [{ id: "shop", name: "Shop" }],
    publicAddresses: ["203.0.113.10"],
    volumes: { count: 3, requestedMb: 15_360 },
    ...overrides,
});
const LEVELS = { cpu: 70, memory: 70, disk: 80 };

function renderTab(answer: ComputePage) {
    const routing = createTestRouter("/compute/compute-1");
    render(
        <routing.wrapper>
            <TooltipProvider>
                <ComputeOverviewTab page={answer} levels={LEVELS} />
            </TooltipProvider>
        </routing.wrapper>,
    );
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("lists the Servers and says how many it survives losing under them", async () => {
    renderTab(page());
    expect(await screen.findByText("Servers: fra-1,fra-2")).toBeTruthy();
    expect(screen.getByText(/^Survives losing 1 Server: If a Server is lost, its Replicas are replaced/)).toBeTruthy();
    expect(screen.queryByText("No failover")).toBeNull();
});

it("says a single Server has no failover, with the way to add one", async () => {
    renderTab(page({ servers: [server("fra-1")] }));
    expect(await screen.findByText("No failover")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add a Server for failover" }).getAttribute("href")).toBe(
        "/compute/add?compute=compute-1",
    );
});

it("lets the person dismiss the advice for a Compute of one Server, which stays dismissed", async () => {
    renderTab(page({ servers: [server("fra-1")] }));
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("No failover")).toBeNull();
    cleanup();
    renderTab(page({ servers: [server("fra-1")] }));
    expect(await screen.findByText("Servers: fra-1")).toBeTruthy();
    expect(screen.queryByText("No failover")).toBeNull();
});

it("says failover is used up while a Server is down", async () => {
    renderTab(page({ servers: [server("fra-1"), server("fra-2", false)] }));
    expect(await screen.findByText("Failover used up until fra-2 is back")).toBeTruthy();
    expect(screen.getByText(/^Failover used up until fra-2 is back: Their Apps without a Volume run/)).toBeTruthy();
    // A Server down is not advice to put away: it shows until the Server is back.
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
});

it("says a Compute being removed, which answers without its Servers, is being removed", async () => {
    renderTab(page({ servers: null }));
    expect(await screen.findByText("Removing this Compute")).toBeTruthy();
});

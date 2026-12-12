import { cleanup, screen, within } from "@testing-library/react";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import { securityContracts } from "@/shared/contracts/app/security";
import { computeSecurity, renderWithApi } from "./security-test.utils";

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
    lifecycleNodes: [],
    environmentCount: 2,
    appCount: 5,
    projects: [{ id: "shop", name: "Shop" }],
    publicAddresses: ["203.0.113.10"],
    volumes: { count: 3, requestedMb: 15_360 },
    ...overrides,
});

const updates = {
    settings: {
        automaticSecurityUpdates: true,
        automaticRestarts: true,
        monthlyUpdates: true,
        restartDay: 0,
        restartHour: 2,
        timeZone: "UTC",
    },
    nextWindow: "2026-11-29T02:00:00.000Z",
    serverOptions: [],
    kernelNotes: [],
    runs: [],
};

function renderTab(answer: ComputePage = page()) {
    return renderWithApi(<ComputeOverviewTab page={answer} />, (api) => {
        api.answer(computeContracts.getSystemUpdates, updates);
        api.answer(
            securityContracts.getComputeSecurity,
            computeSecurity({
                security: {
                    state: "NEEDS_ATTENTION",
                    score: 70,
                    counts: { critical: 0, high: 1, medium: 0, low: 0 },
                },
            }),
        );
    });
}

afterEach(cleanup);

it("says how many Servers it survives losing, lists them, and sums up storage, Updates and Security", async () => {
    renderTab();
    const availability = screen.getByRole("region", { name: "High availability" });
    expect(within(availability).getByText("Survives losing 1 Server")).toBeTruthy();
    expect(screen.getByText("Servers: fra-1,fra-2")).toBeTruthy();
    expect(screen.getByText("15 GB requested")).toBeTruthy();
    expect(screen.getByText("3 Volumes of the Apps here")).toBeTruthy();
    expect(screen.getByText("41–63% used")).toBeTruthy();
    expect(screen.getByText("203.0.113.10")).toBeTruthy();

    expect(await screen.findByText("Installed automatically")).toBeTruthy();
    expect(screen.getByText("None yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Updates" }).getAttribute("href")).toBe(
        "/compute/compute-1?tabName=updates",
    );
    expect(await screen.findByText("1 finding")).toBeTruthy();
    expect(screen.getByText("Needs attention")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Security" }).getAttribute("href")).toBe(
        "/compute/compute-1?tabName=security",
    );
});

it("says which Servers are offline, and that one Server survives no loss", () => {
    renderTab(page({ servers: [server("fra-1"), server("fra-2", false)] }));
    expect(screen.getByText("1 of 2 Servers offline")).toBeTruthy();
    cleanup();
    renderTab(page({ servers: [server("fra-1", true, 41)], volumes: { count: 0, requestedMb: 0 } }));
    expect(screen.getByText("Runs on one Server")).toBeTruthy();
    expect(screen.getByText("41% used")).toBeTruthy();
    expect(screen.getAllByText("None yet").length).toBeGreaterThan(0);
});

it("explains Servers it cannot read", () => {
    renderTab(page({ servers: null, publicAddresses: [] }));
    expect(screen.getByText("Can't load Servers")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "High availability" })).toBeNull();
    expect(screen.getByText("Shows once the Servers answer")).toBeTruthy();
});

import { act, cleanup, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { computeContracts } from "@/shared/contracts/app/compute";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("@/web/components/ui/tabs", () => ({
    TabsList: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    TabsTrigger: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    TabsContent: ({ children, value }: { children: ReactNode; value: string }) => (
        <section aria-label={value}>{children}</section>
    ),
}));
vi.mock("../use-usage-levels", () => ({ useUsageLevels: () => ({ cpu: 70, memory: 70, disk: 80 }) }));
vi.mock("./security-queries", () => ({
    useComputeSecurity: () => ({ data: { security: { counts: { critical: 1, high: 2, medium: 0, low: 0 } } } }),
}));
vi.mock("../disconnect-compute-dialog", () => ({
    DisconnectComputeDialog: ({ children, environmentCount }: { children: ReactNode; environmentCount: number }) => (
        <div data-environments={environmentCount}>{children}</div>
    ),
    DecommissionProgress: ({ computeName }: { computeName: string }) => <p>Uninstalling {computeName}</p>,
}));
vi.mock("./build-capacity-settings", () => ({ default: () => null }));
vi.mock("./compute-detail-tabs", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("./compute-overview-tab", () => ({
    default: ({ page }: { page: { compute: { id: string } } }) => <p>Overview of {page.compute.id}</p>,
}));
vi.mock("./registry-storage-settings", () => ({
    default: ({ computeId }: { computeId: string }) => <p>Image storage of {computeId}</p>,
}));
vi.mock("./system-updates", () => ({
    default: ({ computeId }: { computeId: string }) => <p>System updates of {computeId}</p>,
}));

vi.mock("./security-tab", () => ({
    ComputeSecurityTab: ({ computeId }: { computeId: string }) => <p>Security of {computeId}</p>,
}));

import { TooltipProvider } from "@/web/components/ui/tooltip";
import ComputeDetailPage from "./page";

const page = (overrides: Record<string, unknown> = {}) => ({
    compute: {
        id: "compute-1",
        name: "Production",
        status: "READY",
        publicIpv4: "203.0.113.10",
    },
    servers: [server("server-1")],
    shortestRoom: null,
    lifecycleNodes: [{ name: "old-server", status: "REMOVING", attempts: 0, lastError: null }],
    environmentCount: 1,
    appCount: 2,
    projects: [{ id: "project-1", name: "Shop" }],
    publicAddresses: ["203.0.113.10", "203.0.113.11"],
    volumes: { count: 0, requestedMb: 0 },
    ...overrides,
});

function server(name: string) {
    return {
        name,
        connected: true,
        lost: false,
        forgettable: false,
        os: "ubuntu 26.04",
        architecture: "amd64",
        cpuMillis: 2000,
        memoryBytes: 4 * 1024 ** 3,
        ip: "10.0.0.1",
        kernelVersion: "7.0",
        containerdVersion: "v2.4.3",
        runtimeHealthy: true,
        memoryOk: true,
        diskOk: true,
        pidOk: true,
        firewallOk: true,
        schedulable: true,
        roles: ["general", "ingress"],
    };
}

/** The page with the API answering `answer` for the Compute; it resolves once the page shows. */
async function renderPage(answer: unknown = page(), admin = true) {
    const api = createTestApi();
    api.answer(appContracts.getMe, testMe({ admin }));
    api.answer(computeContracts.getCompute, answer);
    const routing = createTestRouter("/compute/compute-1");
    await act(async () => {
        render(
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>
                        <ComputeDetailPage computeId="compute-1" />
                    </TooltipProvider>
                </api.wrapper>
            </routing.wrapper>,
        );
    });
    return api;
}

describe("Compute detail page", () => {
    afterEach(cleanup);

    it("shows only cleanup progress while decommissioning", async () => {
        const decommissioning = page({ servers: null, lifecycleNodes: [], publicAddresses: [] });
        await renderPage({ ...decommissioning, compute: { ...decommissioning.compute, status: "DECOMMISSIONING" } });
        expect(await screen.findByText("Uninstalling Production")).toBeTruthy();
        expect(screen.queryByText("Overview")).toBeNull();
    });

    it("has four tabs, with the Servers on the Overview", async () => {
        await renderPage();
        await screen.findByRole("heading", { name: "Production" });
        expect(screen.getAllByText(/^(Overview|Security|Updates|Settings)$/)).toHaveLength(4);
        expect(
            within(screen.getByRole("region", { name: "overview" })).getByText("Overview of compute-1"),
        ).toBeTruthy();
    });

    it("says what a connected Compute holds, its Servers' state and its failover, and links to Add Server", async () => {
        await renderPage();
        const add = await screen.findByRole("link", { name: "Add Server" });
        expect(add.getAttribute("href")).toBe("/compute/add?compute=compute-1");
        expect(screen.getByText("1 Server · 1 Project · 2 Apps")).toBeTruthy();
        expect(screen.getByText("Online")).toBeTruthy();
        expect(screen.getByRole("button", { name: "No failover: 1 Server" })).toBeTruthy();
    });

    it("counts the Servers' security findings beside the Security tab", async () => {
        await renderPage();
        await screen.findByRole("heading", { name: "Production" });
        expect(screen.getByText("Security").parentElement?.textContent).toContain("3");
    });

    it("puts the Security tab on Security, and system updates on Updates", async () => {
        await renderPage();
        const security = await screen.findByRole("region", { name: "security" });
        expect(within(security).getByText("Security of compute-1")).toBeTruthy();
        expect(screen.getByText("System updates of compute-1")).toBeTruthy();
    });

    it("keeps build capacity, image storage and removal in Settings", async () => {
        await renderPage();
        expect(await screen.findByText("Image storage of compute-1")).toBeTruthy();
        expect(screen.getByText(/Where builds run and what each one gets/)).toBeTruthy();
        expect(screen.getByRole("link", { name: "Learn more" }).getAttribute("href")).toBe("/docs/builds");
        expect(screen.getByText("Move its Environments to another Compute first.")).toBeTruthy();
        const remove = screen
            .getAllByRole("button", { name: "Remove Compute" })
            .find((button) => button.parentElement?.dataset.environments);
        expect(remove?.parentElement?.dataset.environments).toBe("1");
    });

    it("offers setup and says why for an unreachable Compute", async () => {
        const unreachable = page({ servers: null, publicAddresses: [] });
        await renderPage({ ...unreachable, compute: { ...unreachable.compute, status: "UNREACHABLE" } });
        expect(await screen.findByRole("link", { name: "Continue setup" })).toBeTruthy();
        expect(screen.getByText("Fastploy can't reach this Compute")).toBeTruthy();
    });

    it("shows No access to someone who may not manage Compute", async () => {
        await renderPage(page(), false);
        expect(await screen.findByText("No access")).toBeTruthy();
    });
});

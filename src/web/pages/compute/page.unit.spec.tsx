import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { computeContracts } from "@/shared/contracts/app/compute";
import { TooltipProvider } from "@/web/components/ui/tooltip";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./use-usage-levels", () => ({ useUsageLevels: () => ({ cpu: 70, memory: 70, disk: 85 }) }));

import ComputeListPage from "./page";

afterEach(cleanup);

const GB = 1024 ** 3;

function server(name: string, overrides: Record<string, unknown> = {}, disk = 40) {
    return {
        name,
        connected: true,
        lost: false,
        forgettable: false,
        os: "ubuntu 26.04",
        architecture: "amd64",
        cpuMillis: 8000,
        memoryBytes: 32 * GB,
        ip: "203.0.113.10",
        kernelVersion: "7.0",
        containerdVersion: "2.4.3",
        runtimeHealthy: true,
        memoryOk: true,
        diskOk: true,
        pidOk: true,
        firewallOk: true,
        schedulable: true,
        roles: ["general", "ingress"],
        resources: {
            name,
            cpuUsage: 2,
            cpuCapacity: 8,
            ramUsage: 16 * GB,
            ramCapacity: 32 * GB,
            diskUsageAbsolut: disk * GB,
            diskUsageCapacity: 100 * GB,
        },
        ...overrides,
    };
}

const summary = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
    id,
    name,
    status: "READY",
    serverCount: 3,
    projectCount: 1,
    environmentCount: 1,
    appCount: 13,
    ...overrides,
});

const computePage = (id: string, name: string, servers: unknown[] | null, status = "READY") => ({
    compute: { id, name, status },
    servers,
    shortestRoom: null,
    lifecycleNodes: [],
    environmentCount: 1,
    appCount: 13,
    projects: [{ id: "parcelwise", name: "Parcelwise" }],
    publicAddresses: [],
    volumes: { count: 0, requestedMb: 0 },
});

function renderPage({
    admin = true,
    computes = [summary("fsn", "Falkenstein")] as unknown[],
    pages = [
        computePage("fsn", "Falkenstein", [
            server("fsn-1"),
            server("fsn-2"),
            server("fsn-3", { roles: ["general"] }, 86),
        ]),
    ] as ReturnType<typeof computePage>[],
} = {}) {
    const api = createTestApi();
    api.answer(appContracts.getMe, testMe({ admin }));
    api.answer(computeContracts.listComputes, computes as never);
    api.answer(computeContracts.getCompute, (({ params }: { params: { computeId: string } }) =>
        pages.find(({ compute }) => compute.id === params.computeId)) as never);
    const routing = createTestRouter("/compute");
    render(<ComputeListPage />, {
        wrapper: ({ children }: { children: ReactNode }) => (
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </routing.wrapper>
        ),
    });
    return api;
}

describe("the Compute page", () => {
    it("draws each Compute with its Servers as rows, and the worst Server state in the page's line", async () => {
        renderPage();
        const section = await screen.findByRole("region", { name: "Falkenstein" });
        expect(await within(section).findByText("fsn-1")).toBeTruthy();
        expect(within(section).getByText("3 Servers · 13 Apps · 166 of 300 GB disk used")).toBeTruthy();
        expect(within(section).getByRole("button", { name: "Survives losing 1 Server" })).toBeTruthy();
        expect(within(section).getAllByText("fsn-3 disk 86%")[0]).toBeTruthy();
        expect(within(section).getByText("Disk 86%")).toBeTruthy();
        expect(within(section).getAllByText("8 CPU · 32 GB · 100 GB")).toHaveLength(3);
        expect(within(section).getByRole("link", { name: "Parcelwise" }).getAttribute("href")).toBe("/parcelwise");
        const row = within(section).getByText("fsn-2").closest("a");
        expect(row?.getAttribute("href")).toBe("/compute/fsn?server=fsn-2");
        expect(screen.getByRole("link", { name: "Add Server" }).getAttribute("href")).toBe("/compute/add");
        expect(
            screen.getByText("3 Servers · 13 Apps · 166 of 300 GB disk used", { selector: ".sub span" }),
        ).toBeTruthy();
    });

    it("names a Server in full on hover, as a Server, so one cut short or named like its Compute reads apart", async () => {
        renderPage({ pages: [computePage("fsn", "Falkenstein", [server("Falkenstein")])] });
        const section = await screen.findByRole("region", { name: "Falkenstein" });
        fireEvent.focus(await within(section).findByText("Falkenstein", { selector: ".mono" }));
        expect((await screen.findByRole("tooltip")).textContent).toBe(
            "Server Falkenstein203.0.113.10 · Ubuntu 26.04 · amd64",
        );
        // The head says it is the Compute, where a Server shares its name; one named apart needs no word.
        expect(within(section).getByText("Compute · 1 Server · 13 Apps · 40 of 100 GB disk used")).toBeTruthy();
    });

    it("shows a lost Server without meters, and lets it be forgotten once it may be", async () => {
        renderPage({
            pages: [
                computePage("fsn", "Falkenstein", [
                    server("fsn-1"),
                    server("fsn-2", { connected: false, lost: true, forgettable: true }),
                    server("fsn-3", {}, 86),
                ]),
            ],
        });
        const section = await screen.findByRole("region", { name: "Falkenstein" });
        expect(await within(section).findByText("No data")).toBeTruthy();
        expect(within(section).getAllByText("fsn-2 lost")[0]).toBeTruthy();
        expect(within(section).getByRole("button", { name: "Failover used up until fsn-2 is back" })).toBeTruthy();
        expect(within(section).getByRole("button", { name: "Forget Server" })).toBeTruthy();
        // The page's line names the worst state, then the next.
        expect(screen.getByText("fsn-2 lost", { selector: ".sub span" })).toBeTruthy();
        expect(screen.getByText("fsn-3 disk 86%", { selector: ".sub span" })).toBeTruthy();
    });

    it("puts the Servers that need a look first once the list folds, the lost ones on top", async () => {
        renderPage({
            pages: [
                computePage("fsn", "Falkenstein", [
                    server("fsn-1"),
                    server("fsn-2"),
                    server("fsn-3", {}, 86),
                    server("fsn-4", { connected: false }),
                    server("fsn-5", { memoryOk: false }),
                    server("fsn-6", { connected: false, lost: true }),
                ]),
            ],
        });
        const section = await screen.findByRole("region", { name: "Falkenstein" });
        await within(section).findByText("fsn-6");
        const names = within(section)
            .getAllByText(/^fsn-\d$/)
            .map((name) => name.textContent?.split(",")[0]);
        expect(names).toEqual(["fsn-6", "fsn-4", "fsn-3", "fsn-5"]);
    });

    it("keeps setup actions for a Compute that never connected", async () => {
        renderPage({
            computes: [summary("new", "Office rack", { status: "CONNECTING", serverCount: 0, appCount: 0 })],
            pages: [computePage("new", "Office rack", [], "CONNECTING")],
        });
        const section = await screen.findByRole("region", { name: "Office rack" });
        expect(within(section).getByRole("link", { name: "Continue setup" }).getAttribute("href")).toBe(
            "/compute/add?compute=new",
        );
        expect(await within(section).findByText("Waiting for its first Server to connect.")).toBeTruthy();
    });

    it("names no failover or state for a Compute without Servers, and offers to add one", async () => {
        renderPage({
            computes: [summary("empty", "Primary", { serverCount: 0 })],
            pages: [computePage("empty", "Primary", [])],
        });
        const section = await screen.findByRole("region", { name: "Primary" });
        expect(await within(section).findByText("No Servers yet.", { exact: false })).toBeTruthy();
        expect(within(section).getByRole("link", { name: "Add a Server" }).getAttribute("href")).toBe(
            "/compute/add?compute=empty",
        );
        expect(within(section).queryByText("All online")).toBeNull();
        expect(within(section).queryByRole("button", { name: /failover/i })).toBeNull();
    });

    it("starts with one action and what happens when there is no Compute", async () => {
        renderPage({ computes: [], pages: [] });
        expect(await screen.findByRole("heading", { name: "Connect your first Server" })).toBeTruthy();
        expect(screen.getByRole("link", { name: "Add your first Server" }).getAttribute("href")).toBe("/compute/add");
        expect(screen.queryByRole("link", { name: "Add Server" })).toBeNull();
        expect(screen.getByText("Ubuntu 24.04 or 26.04 on amd64 or arm64, root access")).toBeTruthy();
    });

    it("shows No access to someone who may not manage Compute", async () => {
        renderPage({ admin: false });
        expect(await screen.findByText("No access")).toBeTruthy();
    });
});

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { computeContracts } from "@/shared/contracts/app/compute";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import { notificationContracts } from "@/shared/contracts/app/notifications";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import {
    testApp,
    testComputePage,
    testComputeServer,
    testPoint,
    testServer,
    testVolume,
} from "./monitoring-test.fixture";

vi.mock("@/web/components/custom/app-status-indicator", () => ({ default: () => <span>Live</span> }));
vi.mock("../compute/add-server-link", () => ({
    AddServerLink: () => <button type="button">Add Compute</button>,
}));
// Recharts draws nothing measurable in jsdom; the chart's inputs are what the page decides.
vi.mock("./monitoring-chart", () => ({
    default: ({
        series,
        threshold,
        markers = [],
        stepMs,
    }: {
        series: { label: string }[];
        threshold?: { label: string };
        markers?: { at: number; label: string }[];
        stepMs: number;
    }) => (
        <ul aria-label="Chart lines" data-step={stepMs}>
            {series.map(({ label }) => (
                <li key={label}>{label}</li>
            ))}
            {threshold && <li>{threshold.label}</li>}
            {markers.map(({ at, label }) => (
                <li key={at}>{label}</li>
            ))}
        </ul>
    ),
}));

import MonitoringDashboard from "./monitoring-dashboard";

const NOW = Date.now();
const points = [testPoint(NOW - 120_000), testPoint(NOW - 60_000)];

type Answers = {
    admin?: boolean;
    /** What `/me` answers; by default `testMe({ admin })`. */
    me?: unknown;
    servers?: unknown;
    computes?: unknown;
    apps?: unknown;
    volumes?: unknown;
    /** What every usage history answers instead of its points. */
    history?: unknown;
    /** The Deployments the summed series marks; none by default. */
    markers?: unknown[];
    /** What each Compute page lists; by default each Server in `servers`, online. */
    computePages?: (computeId: string) => unknown;
    /** Where the page opens; Monitoring by default. */
    url?: string;
};

function renderDashboard({
    admin = true,
    servers = [
        testServer("fsn-1"),
        testServer("fsn-2", { cpuUsage: 7.6, computeId: "compute-2", computeName: "Office" }),
    ],
    computes = [
        { id: "compute-1", name: "Falkenstein", status: "READY" },
        { id: "compute-2", name: "Office", status: "READY" },
    ],
    apps = [testApp("web", { cpuUsagePercent: 1 }), testApp("api", { cpuUsagePercent: 9 })],
    volumes = [testVolume("v1"), testVolume("v2", { isBaseVolume: false })],
    computePages,
    me,
    markers = [],
    history,
    url = "/monitoring",
}: Answers = {}) {
    const api = createTestApi();
    const routing = createTestRouter(url);
    const series = vi.fn(({ query }: { query: { range: string; computeId?: string; serverName?: string } }) => ({
        points,
        markers: query.serverName ? [] : markers,
    }));
    // Each Compute answers for its own Servers, as the API does.
    const serverUsage = vi.fn(({ query }: { query: { computeId?: string } }) =>
        Array.isArray(servers) && query.computeId
            ? servers.filter((server: { computeId: string }) => server.computeId === query.computeId)
            : servers,
    );
    api.answer(appContracts.getMe, me ?? testMe({ admin }));
    api.answer(monitoringContracts.listMonitoringComputes, computes);
    api.answer(monitoringContracts.getServerUsage, serverUsage);
    api.answer(monitoringContracts.getAppUsage, () => apps);
    api.answer(monitoringContracts.getVolumeUsage, () => volumes);
    api.answer(monitoringContracts.getServerSeries, history ?? series);
    api.answer(monitoringContracts.getLiveServerUsage, { point: testPoint(NOW) });
    const listed = Array.isArray(servers) ? (servers as { name: string; computeId: string }[]) : [];
    api.answer(computeContracts.getCompute, ({ params }: { params: { computeId: string } }) =>
        computePages
            ? computePages(params.computeId)
            : testComputePage(
                  { id: params.computeId, name: params.computeId },
                  listed
                      .filter((server) => server.computeId === params.computeId)
                      .map(({ name }) => testComputeServer(name)),
              ),
    );
    api.answer(notificationContracts.getNotifications, {
        emailAvailable: true,
        alertEmails: { organization: true, me: true },
        usageAlerts: [{ kind: "SERVER_CPU_HIGH", enabled: true, threshold: 80, minutes: 10 }],
        webhooks: [],
        environments: [],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>
                <TooltipProvider>{children}</TooltipProvider>
            </api.wrapper>
        </routing.wrapper>
    );
    render(<MonitoringDashboard />, { wrapper });
    return { api, series, serverUsage, routing };
}

beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("MonitoringDashboard", () => {
    it("leads the board with the worst Server and lists the Servers, Apps and Volumes", async () => {
        renderDashboard();
        expect(await screen.findByRole("table", { name: "Servers" })).toBeTruthy();
        expect(screen.getByText("2 Servers on 2 Compute")).toBeTruthy();
        expect(screen.getByText("fsn-2 CPU 95%")).toBeTruthy();
        const cpu = screen.getByRole("tab", { name: /^CPU/ });
        expect(cpu.getAttribute("aria-selected")).toBe("true");
        expect(within(cpu).getByText("fsn-2")).toBeTruthy();
        expect(within(cpu).getByText("Average 60% · 16 CPU")).toBeTruthy();
        // The busiest App first, and only the Volumes Apps own.
        const apps = screen.getAllByRole("link", { name: /^app-/ }).map((link) => link.textContent);
        expect(apps[0]).toContain("app-api");
        expect(screen.getByText("4 of 20 GB · 1 Volume")).toBeTruthy();
        expect(screen.getByRole("table", { name: "Servers" }).classList.contains("one-compute")).toBe(false);
    });

    it("draws a line per Server and an admin's own Alert level across the chart", async () => {
        renderDashboard();
        const lines = await screen.findByRole("list", { name: "Chart lines" });
        expect(
            within(lines)
                .getAllByRole("listitem")
                .map((item) => item.textContent),
        ).toEqual(["fsn-1", "fsn-2", "Alert at 80%"]);
    });

    it("draws no Alert level for a member, who can't read the rules", async () => {
        renderDashboard({ admin: false });
        const lines = await screen.findByRole("list", { name: "Chart lines" });
        expect(within(lines).queryByText(/Alert at/)).toBeNull();
        expect(screen.queryByRole("button", { name: "Add Compute" })).toBeNull();
    });

    it("switches the chart to the network's traffic out and in, and the disk to its ranking", async () => {
        renderDashboard();
        await screen.findByRole("list", { name: "Chart lines" });
        fireEvent.mouseDown(screen.getByRole("tab", { name: /^Network/ }));
        const lines = await screen.findByRole("list", { name: "Chart lines" });
        expect(
            within(lines)
                .getAllByRole("listitem")
                .map((item) => item.textContent),
        ).toEqual(["Out", "In"]);
        fireEvent.mouseDown(screen.getByRole("tab", { name: /^Disk/ }));
        expect(await screen.findByText(/Servers by disk, fullest first/)).toBeTruthy();
        expect(screen.getAllByRole("link", { name: /fsn-/ }).length).toBeGreaterThan(0);
    });

    it("marks the Compute's Deployments over a day or less, and none over a week, where they would crowd", async () => {
        renderDashboard({ markers: [{ at: NOW - 90_000, label: "web deployed a3f9c21", result: "failed" }] });
        const lines = await screen.findByRole("list", { name: "Chart lines" });
        expect(await within(lines).findByText("web deployed a3f9c21")).toBeTruthy();
        expect(screen.getByText("Deployments")).toBeTruthy();
        fireEvent.click(screen.getByRole("radio", { name: "7d" }));
        await screen.findByText("Hourly averages");
        expect(screen.queryByText("web deployed a3f9c21")).toBeNull();
        expect(screen.queryByText("Deployments")).toBeNull();
    });

    it("reads every series again for a range that is picked", async () => {
        const { series } = renderDashboard();
        await screen.findByRole("list", { name: "Chart lines" });
        fireEvent.click(screen.getByRole("radio", { name: "7d" }));
        expect(await screen.findByText("Hourly averages")).toBeTruthy();
        const ranges = series.mock.calls.map(([received]) => received.query.range);
        expect(ranges).toContain("7d");
    });

    it("breaks Live lines only where a stored minute is missing, not between ten-second points", async () => {
        renderDashboard();
        await screen.findByRole("list", { name: "Chart lines" });
        fireEvent.click(screen.getByRole("radio", { name: "Live" }));
        expect(await screen.findByText("Every 10 seconds")).toBeTruthy();
        const lines = await screen.findByRole("list", { name: "Chart lines" });
        expect(lines.getAttribute("data-step")).toBe("60000");
    });

    it("reads one Compute's usage once it is picked, and drops the Compute column", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        const { serverUsage } = renderDashboard();
        await screen.findByRole("table", { name: "Servers" });
        fireEvent.keyDown(screen.getByRole("combobox", { name: "Compute: All" }), { key: "ArrowDown" });
        fireEvent.keyDown(await screen.findByRole("option", { name: "Office" }), { key: "Enter" });
        await screen.findByRole("combobox", { name: "Compute: Office" });
        await act(() => Promise.resolve());
        const scopes = serverUsage.mock.calls.map(([received]) => received.query);
        expect(scopes).toContainEqual({ computeId: "compute-2" });
        expect((await screen.findByRole("table", { name: "Servers" })).classList.contains("one-compute")).toBe(true);
    });

    it("shows one Server once it is picked, and keeps the choice in the page's address", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        const servers = [testServer("fsn-1", { cpuUsage: 6 }), testServer("fsn-2")];
        const { series, routing } = renderDashboard({
            servers,
            computes: [{ id: "compute-1", name: "fsn-1", status: "READY" }],
        });
        await screen.findByRole("table", { name: "Servers" });
        fireEvent.keyDown(screen.getByRole("combobox", { name: "Server: All" }), { key: "ArrowDown" });
        fireEvent.keyDown(await screen.findByRole("option", { name: "fsn-2" }), { key: "Enter" });
        await screen.findByRole("combobox", { name: "Server: fsn-2" });
        // A Compute named as its first Server is still told apart: each picker says what it picks.
        expect(screen.getByRole("combobox", { name: "Compute: fsn-1" })).toBeTruthy();
        expect(routing.path()).toBe("/monitoring?compute=compute-1&server=fsn-2");
        await act(() => Promise.resolve());
        expect(series.mock.calls.map(([received]) => received.query)).toContainEqual({
            range: "1h",
            computeId: "compute-1",
            serverName: "fsn-2",
        });
        const table = await screen.findByRole("table", { name: "Servers" });
        expect(within(table).queryByText("fsn-1")).toBeNull();
        expect(within(table).getByText("fsn-2")).toBeTruthy();
        expect(screen.getByText("1 of 2 Servers")).toBeTruthy();
        // An App's Replicas and Volumes are the Compute's, so those sections say they span all its Servers.
        expect(screen.getByText("2 · busiest first · every Server of Falkenstein")).toBeTruthy();
    });

    it("opens on the Server a link names, as a Server's Open in Monitoring does", async () => {
        const { series } = renderDashboard({ url: "/monitoring?compute=compute-2&server=fsn-2" });
        expect(await screen.findByRole("combobox", { name: "Compute: Office" })).toBeTruthy();
        expect(await screen.findByRole("combobox", { name: "Server: fsn-2" })).toBeTruthy();
        expect(series.mock.calls[0]?.[0].query).toEqual({ range: "1h", computeId: "compute-2", serverName: "fsn-2" });
    });

    it("shows the whole Compute when the Server a link names is gone", async () => {
        renderDashboard({ url: "/monitoring?compute=compute-1&server=gone-1" });
        const table = await screen.findByRole("table", { name: "Servers" });
        expect(within(table).getByText("fsn-1")).toBeTruthy();
        expect(screen.queryByRole("combobox", { name: "Server: gone-1" })).toBeNull();
    });

    it("folds a long Servers list behind one button", async () => {
        renderDashboard({ servers: Array.from({ length: 11 }, (_, index) => testServer(`srv-${index}`)) });
        const more = await screen.findByRole("button", { name: "Show all 11 Servers" });
        fireEvent.click(more);
        expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
    });

    it("offers an admin to add Compute while no Server reports usage", async () => {
        renderDashboard({ servers: [], computes: [] });
        expect(await screen.findByRole("heading", { name: "Nothing to monitor yet" })).toBeTruthy();
        expect(await screen.findByRole("button", { name: "Add Compute" })).toBeTruthy();
        expect(screen.getByText("No Servers yet")).toBeTruthy();
    });

    it("keeps the loading board until access and the Compute list answer, then says there is nothing", async () => {
        const held = () => {
            let release = () => {};
            const answered = new Promise<void>((resolve) => {
                release = resolve;
            });
            return { answered, release };
        };
        const me = held();
        const computes = held();
        const { serverUsage } = renderDashboard({
            servers: [],
            me: async () => {
                await me.answered;
                return testMe({ admin: true });
            },
            computes: async () => {
                await computes.answered;
                return [];
            },
        });
        await vi.waitFor(() => expect(serverUsage).toHaveBeenCalled());
        await act(() => Promise.resolve());
        expect(screen.queryByText("No Servers yet")).toBeNull();
        expect(screen.getByRole("region", { name: "Usage" })).toBeTruthy();
        me.release();
        await act(() => Promise.resolve());
        expect(screen.queryByText("No Servers yet")).toBeNull();
        computes.release();
        expect(await screen.findByRole("heading", { name: "Nothing to monitor yet" })).toBeTruthy();
        expect(screen.getByText("No Servers yet")).toBeTruthy();
    });

    it("says which Compute it can't reach instead of claiming there is nothing", async () => {
        renderDashboard({ servers: [], computes: [{ id: "compute-1", name: "Falkenstein", status: "ERROR" }] });
        expect(await screen.findByRole("heading", { name: "Can't reach Falkenstein" })).toBeTruthy();
        expect(screen.getByText("Usage shows once it's back.")).toBeTruthy();
    });

    it("says why the Compute list failed over sections that still load", async () => {
        const { api } = renderDashboard({ computes: new ApiProblem(409, { title: "Monitoring is down" }) });
        expect(await screen.findByText("Monitoring is down")).toBeTruthy();
        expect(await screen.findByRole("table", { name: "Servers" })).toBeTruthy();
        api.answer(monitoringContracts.listMonitoringComputes, []);
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await vi.waitFor(() => expect(screen.queryByText("Monitoring is down")).toBeNull());
    });

    it("loads and fails each section on its own", async () => {
        const { api } = renderDashboard({
            apps: new Promise(() => undefined),
            volumes: new ApiProblem(409, { title: "No Volume usage" }),
        });
        expect(await screen.findByRole("table", { name: "Servers" })).toBeTruthy();
        expect(screen.getByRole("status", { name: "Loading Apps" })).toBeTruthy();
        const volumes = screen.getByRole("region", { name: "Volumes" });
        expect(await within(volumes).findByText("No Volume usage")).toBeTruthy();
        api.answer(monitoringContracts.getVolumeUsage, [testVolume("v1")]);
        fireEvent.click(within(volumes).getByRole("button", { name: "Try again" }));
        expect(await screen.findByRole("table", { name: "Volumes" })).toBeTruthy();
        expect(screen.getByRole("status", { name: "Loading Apps" })).toBeTruthy();
    });

    it("says once that the Servers couldn't be read, for the board and their table", async () => {
        renderDashboard({ servers: new ApiProblem(409, { title: "No Server usage" }) });
        expect(await screen.findByText("No Server usage")).toBeTruthy();
        expect(await screen.findByRole("table", { name: "Apps" })).toBeTruthy();
        expect(screen.queryByRole("heading", { name: "Servers" })).toBeNull();
        expect(screen.queryByRole("region", { name: "Usage" })).toBeNull();
    });

    it("says the history couldn't be read in the chart alone, and reads it again", async () => {
        const { api } = renderDashboard({ history: new ApiProblem(409, { title: "No history" }) });
        const board = screen.getByRole("region", { name: "Usage" });
        expect(await within(board).findByText("No history")).toBeTruthy();
        expect(await screen.findByRole("table", { name: "Servers" })).toBeTruthy();
        api.answer(monitoringContracts.getServerSeries, { points, markers: [] });
        fireEvent.click(within(board).getByRole("button", { name: "Try again" }));
        expect(await screen.findByRole("list", { name: "Chart lines" })).toBeTruthy();
    });

    it("keeps the range on screen while another loads, and shows one already read at once", async () => {
        const { api } = renderDashboard();
        await screen.findByRole("list", { name: "Chart lines" });
        const waiting: (() => void)[] = [];
        api.answer(
            monitoringContracts.getServerSeries,
            () => new Promise((resolve) => waiting.push(() => resolve({ points, markers: [] }))),
        );
        fireEvent.click(screen.getByRole("radio", { name: "7d" }));
        expect(await screen.findByText("Loading 7d")).toBeTruthy();
        // The summed series and one per Server.
        await vi.waitFor(() => expect(waiting).toHaveLength(3));
        expect(screen.getByRole("list", { name: "Chart lines" })).toBeTruthy();
        expect(screen.queryByText("Hourly averages")).toBeNull();
        await act(async () => {
            for (const answer of waiting) answer();
        });
        expect(await screen.findByText("Hourly averages")).toBeTruthy();
        expect(screen.queryByText("Loading 7d")).toBeNull();

        fireEvent.click(screen.getByRole("radio", { name: "1h" }));
        expect(screen.queryByText("Hourly averages")).toBeNull();
        expect(screen.getByRole("list", { name: "Chart lines" })).toBeTruthy();
    });

    it("says No data for a Server that reports no disk", async () => {
        renderDashboard({
            servers: [testServer("fsn-1", { diskUsageCapacity: undefined, diskUsageAbsolut: undefined })],
        });
        const link = await screen.findByRole("link", { name: "Open Server fsn-1" });
        expect(link.getAttribute("href")).toBe("/compute/compute-1?server=fsn-1");
        const row = link.closest("tr") as HTMLElement;
        expect(within(row).getByText("No data")).toBeTruthy();
        expect(screen.getByText("8 CPU · 32 GB")).toBeTruthy();
        expect(screen.getByRole("table", { name: "Servers" }).classList.contains("one-compute")).toBe(true);
    });

    it("lists an App with no usage yet at zero rather than dropping it", async () => {
        renderDashboard({ apps: [testApp("idle", { cpuUsage: 0, cpuUsagePercent: 0, ramUsageBytes: 0 })] });
        const row = (await screen.findByRole("link", { name: /app-idle/ })).closest("tr") as HTMLElement;
        expect(within(row).getAllByText("0%").length).toBeGreaterThan(0);
        expect(within(row).getByText("2 of 2")).toBeTruthy();
    });

    it("shows a dash, not an idle 0, for an App the live sample has no figures for yet", async () => {
        renderDashboard({
            apps: [testApp("new", { measured: false, cpuUsage: 0, cpuUsagePercent: 0, ramUsageBytes: 0 })],
        });
        const row = (await screen.findByRole("link", { name: /app-new/ })).closest("tr") as HTMLElement;
        expect(within(row).queryByText("0%")).toBeNull();
        expect(within(row).getAllByTitle("Not measured yet: the next reading of its Compute has it").length).toBe(3);
        expect(within(row).getByText("2 of 2")).toBeTruthy();
    });

    it("keeps the tab, the lines picked and an open table across a new range", async () => {
        renderDashboard({
            servers: Array.from({ length: 11 }, (_, index) => testServer(`srv-${index}`, { cpuUsage: index / 2 })),
        });
        fireEvent.click(await screen.findByRole("button", { name: "Show all 11 Servers" }));
        fireEvent.mouseDown(screen.getByRole("tab", { name: /^Memory/ }));
        fireEvent.keyDown(screen.getByRole("button", { name: /Lines/ }), { key: "Enter" });
        fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "srv-0" }));
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        fireEvent.click(screen.getByRole("radio", { name: "7d" }));
        await screen.findByText("Hourly averages");
        expect(screen.getByRole("tab", { name: /^Memory/ }).getAttribute("aria-selected")).toBe("true");
        expect(screen.getByRole("button", { name: /1 picked of 11/ })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
        expect(within(await screen.findByRole("list", { name: "Chart lines" })).getByText("srv-0")).toBeTruthy();
    });

    it("labels the board's panel by its tab and moves between tabs with the arrow keys", async () => {
        renderDashboard();
        const cpu = await screen.findByRole("tab", { name: /^CPU/ });
        const panel = screen.getByRole("tabpanel");
        expect(panel.getAttribute("aria-labelledby")).toBe(cpu.id);
        act(() => cpu.focus());
        fireEvent.keyDown(cpu, { key: "ArrowRight" });
        await vi.waitFor(() => expect(document.activeElement?.textContent).toMatch(/^Memory/));
    });

    it("keeps the sections on screen while another Compute's usage loads", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        const { api } = renderDashboard();
        await screen.findByRole("table", { name: "Volumes" });
        let answer: (value: unknown) => void = () => undefined;
        api.answer(monitoringContracts.getServerUsage, () => new Promise((resolve) => (answer = resolve)));
        fireEvent.keyDown(screen.getByRole("combobox", { name: "Compute: All" }), { key: "ArrowDown" });
        fireEvent.keyDown(await screen.findByRole("option", { name: "Office" }), { key: "Enter" });
        await screen.findByRole("combobox", { name: "Compute: Office" });
        await act(() => Promise.resolve());
        expect(screen.getByRole("heading", { name: "Servers" })).toBeTruthy();
        expect(screen.getByRole("link", { name: "Open Server fsn-1" })).toBeTruthy();
        await act(async () => answer([testServer("fsn-2", { computeId: "compute-2", computeName: "Office" })]));
        expect(await screen.findByText("1 Server")).toBeTruthy();
    });

    it("leads the line under the title with a Compute it can't reach, and claims nothing is fine", async () => {
        renderDashboard({
            servers: [testServer("fsn-1")],
            computes: [
                { id: "compute-1", name: "Falkenstein", status: "READY" },
                { id: "compute-2", name: "Office", status: "ERROR" },
            ],
            computePages: (computeId) =>
                computeId === "compute-1"
                    ? testComputePage({ id: "compute-1", name: "Falkenstein" }, [testComputeServer("fsn-1")])
                    : testComputePage({ id: "compute-2", name: "Office", status: "ERROR" }, null),
        });
        expect(await screen.findByText("Can't reach Office")).toBeTruthy();
        expect(screen.queryByText("No Server near its limits")).toBeNull();
    });

    it("shows an admin each Server's state, a lost one that reports nothing last", async () => {
        renderDashboard({
            computePages: (computeId) =>
                computeId === "compute-1"
                    ? testComputePage({ id: "compute-1", name: "Falkenstein" }, [
                          testComputeServer("fsn-1"),
                          testComputeServer("fsn-old", { connected: false, lost: true }),
                      ])
                    : testComputePage({ id: "compute-2", name: "Office" }, [testComputeServer("fsn-2")]),
        });
        const table = await screen.findByRole("table", { name: "Servers" });
        expect(within(table).getByRole("columnheader", { name: "Status" })).toBeTruthy();
        expect(await within(table).findByText("fsn-old")).toBeTruthy();
        const rows = within(table).getAllByRole("row").slice(1);
        expect(within(rows.at(-1) as HTMLElement).getByText("fsn-old")).toBeTruthy();
        expect(within(rows.at(-1) as HTMLElement).getByText("Lost")).toBeTruthy();
        expect(within(rows.at(-1) as HTMLElement).getAllByText("No data")).toHaveLength(3);
        expect(within(rows[0]).getByText("Online")).toBeTruthy();
        // fsn-2 is online but past its CPU level, which its Status names instead.
        const busy = rows.find((row) => within(row).queryByText("fsn-2")) as HTMLElement;
        expect(within(busy).getByTitle("Online").textContent).toBe("CPU 95%");
        expect(screen.getByText("3")).toBeTruthy();
    });

    it("gives a member no Status column, since only an admin may read the Compute pages", async () => {
        renderDashboard({ admin: false });
        const table = await screen.findByRole("table", { name: "Servers" });
        expect(within(table).queryByRole("columnheader", { name: "Status" })).toBeNull();
    });

    it("keeps a short Servers list by Compute and name, and a folded one busiest first", async () => {
        renderDashboard({
            servers: [testServer("b", { cpuUsage: 7 }), testServer("a")],
        });
        const table = await screen.findByRole("table", { name: "Servers" });
        const names = within(table)
            .getAllByRole("link")
            .map((link) => link.getAttribute("aria-label"));
        expect(names).toEqual(["Open Server a", "Open Server b"]);
        cleanup();
        renderDashboard({
            servers: Array.from({ length: 11 }, (_, index) => testServer(`srv-${index}`, { cpuUsage: index / 2 })),
        });
        expect(await screen.findByText("11 · busiest CPU first")).toBeTruthy();
        const first = within(await screen.findByRole("table", { name: "Servers" })).getAllByRole("link")[0];
        expect(first.getAttribute("aria-label")).toBe("Open Server srv-10");
    });

    it("keeps the numbers on screen and says so when a refresh fails", async () => {
        const { api } = renderDashboard();
        await screen.findByRole("heading", { name: "Apps" });
        api.answer(monitoringContracts.getAppUsage, new ApiProblem(503, { title: "Compute offline" }));
        await act(() => api.queryClient.refetchQueries());
        expect(await screen.findByText("Couldn't refresh")).toBeTruthy();
        expect(screen.getByRole("link", { name: /app-api/ })).toBeTruthy();
    });
});

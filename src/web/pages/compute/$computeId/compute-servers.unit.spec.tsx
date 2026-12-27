import { act, cleanup, fireEvent, render as renderInto, screen, waitFor, within } from "@testing-library/react";
import { type ReactElement, useState } from "react";
import type { ComputeNodeLifecycleModel } from "@/shared/model/compute-management.model";

const mocks = vi.hoisted(() => ({
    input: vi.fn(),
    series: vi.fn(),
    fromMutation: vi.fn(),
    forgetServer: vi.fn(),
    retryCleanup: vi.fn(),
    keepServer: vi.fn(),
    setRole: vi.fn(),
    confirm: vi.fn(),
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (select: (state: object) => unknown) => select({ openInputDialog: mocks.input }),
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));
vi.mock("../compute-dialogs", () => ({
    RemoveServerDialog: ({ serverName, children }: { serverName: string; children: React.ReactNode }) => (
        <div data-testid={`remove-${serverName}`}>{children}</div>
    ),
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { computeContracts } from "@/shared/contracts/app/compute";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import ComputeServers from "./compute-servers";

type ServersProps = Omit<Parameters<typeof ComputeServers>[0], "computeName" | "levels" | "onOpenServer">;

/** The columns with the product's usage levels, opening a Server's drawer the way the page does. */
function Servers(props: ServersProps) {
    const [open, setOpen] = useState<string>();
    return (
        <TooltipProvider>
            <ComputeServers
                computeName="Production"
                levels={{ cpu: 70, memory: 70, disk: 80 }}
                openServer={open}
                onOpenServer={setOpen}
                {...props}
            />
        </TooltipProvider>
    );
}

/** Renders inside a fresh test API whose Server changes answer through the mocks, with the body's Server named. */
function render(ui: ReactElement) {
    const api = createTestApi();
    const named = (mock: (...args: unknown[]) => unknown, ...fields: string[]) =>
        (({ params, body }: { params: Record<string, string>; body: unknown }) => {
            const sent = body as Record<string, unknown>;
            mock(params.computeId, sent.server, ...fields.map((field) => sent[field]));
            return undefined;
        }) as never;
    api.answer(computeContracts.forgetServer, named(mocks.forgetServer, "confirmation"));
    api.answer(computeContracts.retryServerCleanup, named(mocks.retryCleanup));
    api.answer(computeContracts.keepServer, named(mocks.keepServer));
    api.answer(computeContracts.setServerRoles, named(mocks.setRole, "roles"));
    api.answer(monitoringContracts.getServerSeries, (received) => {
        mocks.series(received.query);
        return { points: [], markers: [] };
    });
    const routing = createTestRouter("/compute/compute-1");
    return renderInto(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>{children}</api.wrapper>
            </routing.wrapper>
        ),
    });
}

const lifecycleNode = (name: string, overrides: Partial<ComputeNodeLifecycleModel>): ComputeNodeLifecycleModel => ({
    name,
    status: "ERROR",
    attempts: 0,
    lastError: null,
    ...overrides,
});

const card = (name: string) => screen.getAllByText(name)[0].closest(".cp-srv-col") as HTMLElement;

beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    mocks.fromMutation.mockImplementation((run: () => unknown) => Promise.resolve(run()));
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("retries a failed cleanup task and offers another removal after a failed drain", async () => {
    render(
        <Servers
            computeId="compute-1"
            servers={[]}
            lifecycleNodes={[
                lifecycleNode("uninstall-failed", { phase: "UNINSTALL", lastError: "uninstall failed" }),
                lifecycleNode("drain-failed", { lastError: "Timed out moving Apps" }),
                lifecycleNode("finalizing", { status: "DECOMMISSIONING", phase: "FINALIZE" }),
            ]}
        />,
    );

    expect(within(card("uninstall-failed")).getByText("Cleanup failed")).toBeTruthy();
    expect(within(card("uninstall-failed")).queryByText("Remove again")).toBeNull();
    expect(within(card("drain-failed")).getByText("Timed out moving Apps")).toBeTruthy();
    expect(within(card("drain-failed")).queryByRole("button", { name: "Retry" })).toBeNull();
    // Only a failed cleanup needs the command to clean up by hand.
    expect(within(card("uninstall-failed")).getByRole("button", { name: "Copy cleanup command" })).toBeTruthy();
    expect(within(card("finalizing")).queryByRole("button", { name: "Copy cleanup command" })).toBeNull();
    expect(within(card("drain-failed")).getByRole("button", { name: "Remove again" })).toBeTruthy();
    expect(within(card("finalizing")).getByText("Finalizing")).toBeTruthy();
    expect(within(card("finalizing")).queryByRole("button", { name: "Retry" })).toBeNull();

    await act(async () => fireEvent.click(within(card("uninstall-failed")).getByRole("button", { name: "Retry" })));
    await waitFor(() => expect(mocks.retryCleanup).toHaveBeenCalledWith("compute-1", "uninstall-failed"));
});

it("says that an install failed, at which step and why, with the command to go on or the removal", () => {
    const install = { step: "firewall", detail: "nft: no nf_tables.", reportedAt: null } as const;
    render(
        <Servers
            computeId="compute-1"
            servers={[]}
            lifecycleNodes={[
                lifecycleNode("failed", { status: "ENROLLING", install: { ...install, state: "FAILED" } }),
                lifecycleNode("stopped", { status: "ENROLLING", install: { ...install, state: "SILENT" } }),
                lifecycleNode("busy", {
                    status: "ENROLLING",
                    install: { state: "INSTALLING", step: "packages", detail: null, reportedAt: null },
                }),
            ]}
        />,
    );

    expect(screen.queryByText("Removing")).toBeNull();
    const failed = within(card("failed"));
    expect(failed.getByText("Install failed")).toBeTruthy();
    expect(failed.getByText("Turn on the firewall")).toBeTruthy();
    expect(failed.getByText("nft: no nf_tables.")).toBeTruthy();
    expect(failed.getByText(/^Fix the cause, then run this on the Server/)).toBeTruthy();
    expect(failed.getByText("sudo /usr/local/bin/fastploy-agent repair")).toBeTruthy();
    expect(within(screen.getByTestId("remove-failed")).getByRole("button", { name: "Remove Server" })).toBeTruthy();
    expect(within(card("stopped")).getByText("Install stopped")).toBeTruthy();
    expect(within(card("stopped")).getByRole("button", { name: "Copy install command" })).toBeTruthy();
    expect(within(card("busy")).getByText("Installing")).toBeTruthy();
    expect(within(card("busy")).queryByRole("button", { name: "Copy install command" })).toBeNull();
});

it("forgets a Server only after its name is confirmed", async () => {
    mocks.input.mockResolvedValueOnce(undefined).mockResolvedValueOnce("drain-failed");
    render(
        <Servers
            computeId="compute-1"
            servers={[]}
            lifecycleNodes={[lifecycleNode("drain-failed", { status: "DECOMMISSIONING" })]}
        />,
    );
    expect(screen.getByText("Removing")).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Forget" })));
    expect(mocks.forgetServer).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Forget" })));
    expect(mocks.input).toHaveBeenLastCalledWith(
        expect.objectContaining({
            title: "Forget drain-failed?",
            description: "Disconnects drain-failed from Fastploy. Run the cleanup command to remove the software.",
            confirmationValue: "drain-failed",
        }),
    );
    await waitFor(() => expect(mocks.forgetServer).toHaveBeenCalledWith("compute-1", "drain-failed", "drain-failed"));
});

it("shows why the last removal of a Server that is still here stopped, until it is dismissed", async () => {
    const server = (name: string) => ({
        name,
        ip: "10.0.0.1",
        connected: true,
        cpuMillis: 2000,
        memoryBytes: 4 * 1024 ** 3,
        roles: ["general"],
    });
    render(
        <Servers
            computeId="compute-1"
            servers={[server("restored"), server("healthy")] as never}
            lifecycleNodes={[
                lifecycleNode("restored", {
                    status: "ACTIVE",
                    lastError: "web could not move to another Server. No Server has room.",
                }),
                lifecycleNode("healthy", { status: "ACTIVE" }),
            ]}
        />,
    );

    expect(screen.getByText("Removal stopped: web could not move to another Server. No Server has room.")).toBeTruthy();
    // A Server not handed to its cleanup yet gets no second, cleanup card.
    expect(screen.queryByText("Cleanup failed")).toBeNull();
    expect(screen.getAllByText("Removal stopped:", { exact: false })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(mocks.keepServer).toHaveBeenCalledWith("compute-1", "restored"));
});

it("shows what a drain for a removal waits for, and keeps the Server on request", async () => {
    render(
        <Servers
            computeId="compute-1"
            servers={[]}
            lifecycleNodes={[
                lifecycleNode("leaving", {
                    status: "DECOMMISSIONING",
                    phase: "DRAIN",
                    waitingFor: "Starting web on other Servers before it stops here.",
                }),
            ]}
        />,
    );

    expect(within(card("leaving")).getByText("Moving Apps")).toBeTruthy();
    expect(within(card("leaving")).getByText("Starting web on other Servers before it stops here.")).toBeTruthy();
    // The Server still serves its Apps, so it cannot be forgotten.
    expect(within(card("leaving")).queryByRole("button", { name: "Forget" })).toBeNull();
    expect(within(card("leaving")).queryByRole("button", { name: "Copy cleanup command" })).toBeNull();

    await act(async () => fireEvent.click(within(card("leaving")).getByRole("button", { name: "Keep Server" })));
    await waitFor(() => expect(mocks.keepServer).toHaveBeenCalledWith("compute-1", "leaving"));
    expect(mocks.fromMutation).toHaveBeenCalledWith(expect.any(Function), "Server kept");
});

const fullServer = (overrides: Record<string, unknown> = {}) => ({
    name: "app-1",
    ip: "10.0.0.1",
    connected: true,
    lost: false,
    forgettable: false,
    cpuMillis: 2000,
    memoryBytes: 4 * 1024 ** 3,
    os: "ubuntu 26.04",
    architecture: "amd64",
    kernelVersion: "7.0",
    containerdVersion: "v2.4.3",
    runtimeHealthy: true,
    memoryOk: true,
    diskOk: true,
    pidOk: true,
    firewallOk: true,
    schedulable: true,
    roles: ["general", "ingress"],
    ...overrides,
});

/** Opens a Server's drawer from its column's head, as a click does. */
async function openDetails(name: string) {
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}, .*: open its details$`) }));
    return within(await screen.findByRole("dialog"));
}

it("shows each Server's state, size, roles and usage, in the warn colour at its Usage Alert level", async () => {
    const GB = 1024 ** 3;
    render(
        <Servers
            computeId="compute-1"
            servers={
                [
                    fullServer({
                        name: "fsn-3",
                        roles: ["general"],
                        resources: {
                            name: "fsn-3",
                            cpuUsage: 0.5,
                            cpuCapacity: 4,
                            ramUsage: 4 * GB,
                            ramCapacity: 16 * GB,
                            diskUsageAbsolut: 86 * GB,
                            diskUsageCapacity: 100 * GB,
                        },
                    }),
                    fullServer({ name: "fsn-2", connected: false, lost: true }),
                ] as never
            }
            lifecycleNodes={[]}
        />,
    );
    const busy = within(card("fsn-3"));
    expect(busy.getByText("Disk 86%")).toBeTruthy();
    expect(busy.getByText("4 CPU · 16 GB · 100 GB")).toBeTruthy();
    expect(busy.getByText("Apps")).toBeTruthy();
    expect(busy.getByText("86%").className).toContain("text-warn-text");
    expect(busy.getByText("13%").className).not.toContain("text-warn-text");
    const lost = within(card("fsn-2"));
    expect(lost.getAllByText("Lost").length).toBeGreaterThan(0);
    expect(lost.getByText("No data")).toBeTruthy();
    // Its details say what the full disk needs, in one line.
    const details = await openDetails("fsn-3");
    // Its head names the Compute too, which can share the Server's name.
    expect(details.getByText("Server on Compute Production · Apps")).toBeTruthy();
    expect(details.getByText("Disk 86% full, 86 of 100 GB. Free space or give fsn-3 a larger disk.")).toBeTruthy();
});

it("says what a roles change moves before it changes the roles", async () => {
    render(
        <Servers
            computeId="compute-1"
            servers={[fullServer(), fullServer({ name: "build-1", roles: ["build"] })] as never}
            lifecycleNodes={[]}
        />,
    );
    let drawer = await openDetails("app-1");
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(drawer.getByRole("combobox"));
    await act(async () => fireEvent.click(await screen.findByRole("option", { name: "Builds" })));
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
            title: "Change app-1 to Builds?",
            description:
                "Runs builds and no Apps, and serves no web traffic. Its Apps start on other Apps Servers first, then stop here. It leaves the Compute's DNS first, so visitors go to the other Web traffic Servers.",
        }),
    );
    expect(mocks.setRole).not.toHaveBeenCalled();
    cleanup();

    render(
        <Servers
            computeId="compute-1"
            servers={[fullServer({ name: "build-1", roles: ["build"] })] as never}
            lifecycleNodes={[]}
        />,
    );
    drawer = await openDetails("build-1");
    mocks.confirm.mockResolvedValueOnce(true);
    fireEvent.click(drawer.getByRole("combobox"));
    await act(async () => fireEvent.click(await screen.findByRole("option", { name: "Web traffic" })));
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
            title: "Change build-1 to Web traffic?",
            description: "Runs no Apps, and serves the Compute's domains on ports 80 and 443.",
        }),
    );
    await waitFor(() => expect(mocks.setRole).toHaveBeenCalledWith("compute-1", "build-1", ["ingress"]));
});

it("says that databases move away first when a Server gives up the Databases role", async () => {
    const both = fullServer({ name: "app-1", roles: ["general", "database"] });
    render(<Servers computeId="compute-1" servers={[both] as never} lifecycleNodes={[]} />);
    const drawer = await openDetails("app-1");
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(drawer.getByRole("combobox"));
    await act(async () => fireEvent.click(await screen.findByRole("option", { name: "Apps" })));
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
            title: "Change app-1 to Apps?",
            description: expect.stringContaining("Move its databases to other Servers first."),
        }),
    );
    expect(mocks.setRole).not.toHaveBeenCalled();
});

it("names the roles, one health line and the containers in the Server details", async () => {
    render(
        <Servers
            computeId="compute-1"
            servers={
                [
                    fullServer({
                        name: "build-1",
                        roles: ["build", "ingress"],
                        memoryOk: false,
                        diskOk: false,
                        firewallOk: false,
                        runtimeHealthy: false,
                    }),
                ] as never
            }
            lifecycleNodes={[]}
        />,
    );
    const sheet = await openDetails("build-1");
    expect(sheet.getAllByText("Builds · Web traffic").length).toBeGreaterThan(0);
    // Monitoring opens on this Server, not on every Compute.
    expect(sheet.getByRole("link", { name: "Open in Monitoring" }).getAttribute("href")).toBe(
        "/monitoring?compute=compute-1&server=build-1",
    );
    expect(sheet.getAllByText("Firewall not working (its Apps are down), Low memory, Low disk").length).toBeGreaterThan(
        0,
    );
    expect(sheet.getByText("containerd v2.4.3")).toBeTruthy();
    expect(sheet.getByText("2 CPU · 4 GB")).toBeTruthy();
    expect(sheet.getByText("ubuntu 26.04")).toBeTruthy();
    expect(sheet.getByText("amd64")).toBeTruthy();
    expect(sheet.getByText("Connected")).toBeTruthy();
    expect(sheet.getByRole("button", { name: "Copy IP address" })).toBeTruthy();
    expect(sheet.getByRole("button", { name: "About health" })).toBeTruthy();
    // Its usage over the last day, read for this Server alone.
    expect(sheet.getByText("last 24 hours")).toBeTruthy();
    await waitFor(() =>
        expect(mocks.series).toHaveBeenCalledWith({ computeId: "compute-1", serverName: "build-1", range: "24h" }),
    );
    expect(sheet.getByRole("button", { name: "Remove Server" })).toBeTruthy();
    cleanup();

    render(
        <Servers
            computeId="compute-1"
            servers={
                [
                    fullServer({
                        name: "new-1",
                        containerdVersion: null,
                        cpuMillis: null,
                        memoryBytes: null,
                        connected: false,
                    }),
                ] as never
            }
            lifecycleNodes={[]}
        />,
    );
    expect(within(card("new-1")).getAllByText("Offline").length).toBeGreaterThan(0);
    const details = await openDetails("new-1");
    expect(details.getByText("Not set up yet")).toBeTruthy();
    expect(details.getAllByText("Not reported yet")).toHaveLength(1);
    expect(details.getByText("Not connected")).toBeTruthy();
});

it("tells a firewall that does not work from containers that do not answer", async () => {
    render(
        <Servers
            computeId="compute-1"
            servers={
                [
                    fullServer({ name: "app-1", firewallOk: false }),
                    fullServer({ name: "app-2", runtimeHealthy: false }),
                ] as never
            }
            lifecycleNodes={[]}
        />,
    );
    expect((await openDetails("app-1")).getAllByText("Firewall not working").length).toBeGreaterThan(0);
    cleanup();
    render(
        <Servers
            computeId="compute-1"
            servers={[fullServer({ name: "app-2", runtimeHealthy: false })] as never}
            lifecycleNodes={[]}
        />,
    );
    expect((await openDetails("app-2")).getAllByText("Containers not answering").length).toBeGreaterThan(0);
});

it("says nothing of containers on a Server whose install has not set them up yet", async () => {
    render(
        <Servers
            computeId="compute-1"
            servers={[fullServer({ name: "new-1", containerdVersion: null, runtimeHealthy: false })] as never}
            lifecycleNodes={[]}
        />,
    );
    expect((await openDetails("new-1")).queryByText("Containers not answering")).toBeNull();
});

it("says a lost Server's Replicas run on other Servers until it is back, or that its Apps are down with none up", async () => {
    render(
        <Servers
            computeId="compute-1"
            servers={
                [fullServer({ name: "app-1" }), fullServer({ name: "app-2", connected: false, lost: true })] as never
            }
            lifecycleNodes={[]}
        />,
    );
    expect(
        within(card("app-2")).getByText("Its Replicas are replaced on the other Servers until it is back."),
    ).toBeTruthy();
    const details = await openDetails("app-2");
    expect(details.getByText("app-2 is lost")).toBeTruthy();
    cleanup();
    render(
        <Servers
            computeId="compute-1"
            servers={[fullServer({ name: "app-2", connected: false, lost: true })] as never}
            lifecycleNodes={[]}
        />,
    );
    expect(
        within(card("app-2")).getByText("Its Apps are down until it is back: no other Server is up to take them."),
    ).toBeTruthy();
});

it("names a connected Server's health problem on its column, not only in its details", () => {
    render(
        <Servers
            computeId="compute-1"
            servers={[fullServer({ name: "app-1", firewallOk: false })] as never}
            lifecycleNodes={[]}
        />,
    );
    expect(screen.getByRole("button", { name: "app-1, Firewall not working: open its details" })).toBeTruthy();
});

it("offers to forget a Server Fastploy can't reach, even the Compute's last, after its name is confirmed", async () => {
    mocks.input.mockResolvedValueOnce("gone-1");
    render(
        <Servers
            computeId="compute-1"
            servers={
                [
                    fullServer({ name: "gone-1", connected: false, forgettable: true }),
                    fullServer({ name: "quiet-1", connected: false }),
                ] as never
            }
            lifecycleNodes={[]}
        />,
    );
    // Not lost yet: it may still come back, so it is removed, not forgotten.
    expect((await openDetails("quiet-1")).queryByRole("button", { name: "Forget Server" })).toBeNull();
    cleanup();
    render(
        <Servers
            computeId="compute-1"
            servers={[fullServer({ name: "gone-1", connected: false, forgettable: true })] as never}
            lifecycleNodes={[]}
        />,
    );
    const details = await openDetails("gone-1");
    await act(async () => fireEvent.click(details.getByRole("button", { name: "Forget Server" })));
    expect(mocks.input).toHaveBeenLastCalledWith(
        expect.objectContaining({
            title: "Forget gone-1?",
            description:
                "Removes gone-1 from this Compute without waiting for it to answer. If the Server comes back, run the cleanup command on it.",
            confirmationValue: "gone-1",
            okButton: "Forget Server",
        }),
    );
    await waitFor(() => expect(mocks.forgetServer).toHaveBeenCalledWith("compute-1", "gone-1", "gone-1"));
    expect(mocks.fromMutation).toHaveBeenCalledWith(expect.any(Function), "Server forgotten");
});

it("folds five or more Servers to three on a phone, with a button for the rest", () => {
    render(
        <Servers
            computeId="compute-1"
            servers={["fsn-1", "fsn-2", "fsn-3", "fsn-4", "fsn-5"].map((name) => fullServer({ name })) as never}
            lifecycleNodes={[]}
        />,
    );
    const grid = card("fsn-1").parentElement as HTMLElement;
    expect(grid.className).toContain("folded");
    fireEvent.click(screen.getByRole("button", { name: "Show all 5 Servers" }));
    expect(grid.className).not.toContain("folded");
    expect(screen.getByRole("button", { name: "Show fewer" }).getAttribute("aria-expanded")).toBe("true");
    cleanup();
    render(
        <Servers
            computeId="compute-1"
            servers={["fsn-1", "fsn-2", "fsn-3", "fsn-4"].map((name) => fullServer({ name })) as never}
            lifecycleNodes={[]}
        />,
    );
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
});

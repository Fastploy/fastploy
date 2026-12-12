import { act, cleanup, fireEvent, render as renderInto, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import type { ComputeNodeLifecycleModel } from "@/shared/model/compute-management.model";

const mocks = vi.hoisted(() => ({
    input: vi.fn(),
    fromMutation: vi.fn(),
    forgetServer: vi.fn(),
    retryCleanup: vi.fn(),
    keepServer: vi.fn(),
    setRole: vi.fn(),
    confirm: vi.fn(),
    terminalServers: vi.fn((): { id: string; name: string }[] => []),
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (select: (state: object) => unknown) => select({ openInputDialog: mocks.input }),
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("./security-queries", () => ({ useTerminalServers: mocks.terminalServers }));
vi.mock("./terminal-sessions", () => ({
    OpenTerminalButton: ({ server }: { server: { id: string; name: string } }) => (
        <button type="button">Open terminal on {server.name}</button>
    ),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));
vi.mock("../compute-dialogs", () => ({
    RemoveServerDialog: ({ serverName, children }: { serverName: string; children: React.ReactNode }) => (
        <div data-testid={`remove-${serverName}`}>{children}</div>
    ),
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { computeContracts } from "@/shared/contracts/app/compute";
import ComputeServers from "./compute-servers";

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
    return renderInto(ui, { wrapper: api.wrapper });
}

const lifecycleNode = (name: string, overrides: Partial<ComputeNodeLifecycleModel>): ComputeNodeLifecycleModel => ({
    name,
    status: "ERROR",
    attempts: 0,
    lastError: null,
    ...overrides,
});

const card = (name: string) => screen.getByText(name).closest("li") as HTMLElement;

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
        <ComputeServers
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
        <ComputeServers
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
        <ComputeServers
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

it("pages more than ten Servers", () => {
    const servers = Array.from({ length: 11 }, (_, index) => ({
        name: `server-${index}`,
        ip: `10.0.0.${index}`,
        connected: true,
        cpuMillis: 2000,
        memoryBytes: 4 * 1024 ** 3,
        roles: ["general"],
    }));
    render(<ComputeServers computeId="compute-1" servers={servers as never} lifecycleNodes={[]} />);
    expect(screen.getAllByText(/^server-\d+$/)).toHaveLength(10);
    expect(screen.getByText("Page 1 of 2")).toBeTruthy();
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
        <ComputeServers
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
        <ComputeServers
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

it("says what a roles change moves before it changes the roles", async () => {
    mocks.terminalServers.mockReturnValue([{ id: "node-1", name: "app-1" }]);
    render(
        <ComputeServers
            computeId="compute-1"
            servers={[fullServer(), fullServer({ name: "build-1", roles: ["build"] })] as never}
            lifecycleNodes={[]}
        />,
    );
    expect(screen.getAllByText("Roles")).toHaveLength(2);
    // The terminal opens only on the Servers it can reach.
    expect(screen.getByRole("button", { name: "Open terminal on app-1" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open terminal on build-1" })).toBeNull();

    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getAllByRole("combobox")[0]);
    await act(async () => fireEvent.click(await screen.findByRole("option", { name: "Builds" })));
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
            title: "Change app-1 to Builds?",
            description:
                "Runs builds and no Apps, and serves no web traffic. Its Apps start on other Apps Servers first, then stop here. It leaves the Compute's DNS first, so visitors go to the other Web traffic Servers.",
        }),
    );
    expect(mocks.setRole).not.toHaveBeenCalled();

    mocks.confirm.mockResolvedValueOnce(true);
    fireEvent.click(screen.getAllByRole("combobox")[1]);
    await act(async () => fireEvent.click(await screen.findByRole("option", { name: "Web traffic" })));
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
            title: "Change build-1 to Web traffic?",
            description: "Runs no Apps, and serves the Compute's domains on ports 80 and 443.",
        }),
    );
    await waitFor(() => expect(mocks.setRole).toHaveBeenCalledWith("compute-1", "build-1", ["ingress"]));
});

it("names the roles, one health line and the containers in the Server details", async () => {
    render(
        <ComputeServers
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
                    fullServer({ name: "new-1", containerdVersion: null, cpuMillis: null, memoryBytes: null }),
                ] as never
            }
            lifecycleNodes={[]}
        />,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Details" })[0]);
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText("Builds · Web traffic")).toBeTruthy();
    expect(within(sheet).getByText("Firewall not working (its Apps are down), Low memory, Low disk")).toBeTruthy();
    expect(within(sheet).getByText("containerd v2.4.3")).toBeTruthy();
    expect(within(sheet).getByText("Connected")).toBeTruthy();
    expect(within(sheet).getByText("2 cores")).toBeTruthy();
    cleanup();

    render(
        <ComputeServers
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
    expect(screen.getByText("Offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = await screen.findByRole("dialog");
    expect(within(details).getByText("Not set up yet")).toBeTruthy();
    expect(within(details).getAllByText("Not reported yet")).toHaveLength(2);
});

it("tells a firewall that does not work from containers that do not answer", () => {
    render(
        <ComputeServers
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
    expect(screen.getByText("Firewall not working")).toBeTruthy();
    expect(screen.getByText("Containers not answering")).toBeTruthy();
});

it("says nothing of containers on a Server whose install has not set them up yet", () => {
    render(
        <ComputeServers
            computeId="compute-1"
            servers={[fullServer({ name: "new-1", containerdVersion: null, runtimeHealthy: false })] as never}
            lifecycleNodes={[]}
        />,
    );
    expect(screen.queryByText("Containers not answering")).toBeNull();
});

it("says a lost Server's Apps run on other Servers until it is back", async () => {
    render(
        <ComputeServers
            computeId="compute-1"
            servers={[fullServer({ name: "app-2", connected: false, lost: true })] as never}
            lifecycleNodes={[]}
        />,
    );
    expect(screen.getByText("Lost")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = await screen.findByRole("dialog");
    expect(within(details).getByText("Lost: its Apps run on other Servers until it is back")).toBeTruthy();
});

it("offers to forget a Server Fastploy can't reach, even the Compute's last, after its name is confirmed", async () => {
    mocks.input.mockResolvedValueOnce("gone-1");
    render(
        <ComputeServers
            computeId="compute-1"
            servers={
                [
                    fullServer({ name: "gone-1", connected: false, forgettable: true }),
                    fullServer({ name: "quiet-1", connected: false }),
                    fullServer({ name: "back-1", connected: true, lost: true, forgettable: true }),
                ] as never
            }
            lifecycleNodes={[]}
        />,
    );

    expect(screen.getByText("Fastploy can't reach gone-1. If it is gone for good, forget it.")).toBeTruthy();
    // Not heard from for under 5 minutes: it may still come back.
    expect(screen.queryByText(/Fastploy can't reach quiet-1/)).toBeNull();
    // Lost, but connected again while it catches up.
    expect(screen.queryByText(/Fastploy can't reach back-1/)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Forget Server" })).toHaveLength(1);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Forget Server" })));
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

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

const mocks = vi.hoisted(() => {
    return {
        createCompute: vi.fn(),
        createServerSetup: vi.fn(),
        install: vi.fn(),
        removeServer: vi.fn(),
    };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { computeContracts } from "@/shared/contracts/app/compute";
import { AddServerDialog, ConnectComputeDialog, RemoveServerDialog } from "./compute-dialogs";

let api = createTestApi();
let invalidated = vi.spyOn(api.queryClient, "invalidateQueries");
let routing = createTestRouter();
function Wrapper({ children }: { children: ReactNode }) {
    return (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

/** Renders a dialog inside a fresh test API whose Compute routes answer through the mocks. */
function renderWithApi(ui: ReactElement) {
    api = createTestApi();
    routing = createTestRouter();
    invalidated = vi.spyOn(api.queryClient, "invalidateQueries");
    api.answer(computeContracts.createCompute, ({ body }) => mocks.createCompute(body));
    api.answer(computeContracts.createServerSetup, ({ params, body }) =>
        mocks.createServerSetup(params.computeId, (body as { roles: string[] }).roles),
    );
    api.answer(computeContracts.getServerInstall, ({ params, body }) =>
        mocks.install(params.computeId, (body as { setupCode: string }).setupCode),
    );
    api.answer(computeContracts.removeServer, ({ params, body }) => {
        const { server, eraseData } = body as { server: string; eraseData: boolean };
        mocks.removeServer(params.computeId, server, eraseData);
        return undefined;
    });
    return render(ui, { wrapper: Wrapper });
}
/** Whether the list and the Compute's page were asked to read again. */
const computesInvalidated = () =>
    invalidated.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === '["app","computes"]').length;

const command = "curl -fsSL https://agents.example.test/install.sh | sudo sh";
const installed = { steps: [{ step: "installed", state: "SUCCEEDED", detail: null }], serverName: "home-vm-1" };
/** The install read again, as its interval would. */
const poll = () => act(() => api.queryClient.refetchQueries({ queryKey: ["app", "server-install"], type: "active" }));
const footerClose = () =>
    screen.getAllByRole("button", { name: "Close" }).find((button) => button.textContent === "Close") as HTMLElement;

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe("ConnectComputeDialog", () => {
    it("creates a Compute on one screen, then follows its first Server's install until it is installed", async () => {
        mocks.createCompute.mockResolvedValue({
            computeId: "compute-1",
            computeName: "Production",
            installerCommand: command,
            setupCode: "FP-AAAA",
        });
        mocks.install.mockResolvedValue({ steps: [], serverName: null });
        renderWithApi(<ConnectComputeDialog />);
        fireEvent.click(screen.getByRole("button", { name: "Add Compute" }));
        // Requirements are folded on the same screen as the fields: what the installer's preflight checks.
        expect(screen.getByText("Requirements")).toBeTruthy();
        expect(screen.getByText("Ubuntu 24.04 or 26.04 on amd64 or arm64, root access")).toBeTruthy();
        expect(
            screen.getByText(
                "2 CPUs, 4 GB memory, at least 40 GiB free on an ext4 or XFS root disk, more on a larger disk",
            ),
        ).toBeTruthy();
        expect(screen.getByText("No Docker needed; one already installed can stay")).toBeTruthy();
        expect(screen.getByText("ufw turned off: Fastploy's firewall replaces it")).toBeTruthy();
        expect(screen.getByText("UDP 51820 open between Servers")).toBeTruthy();
        expect(screen.queryByText(/Control Servers: private TCP/)).toBeNull();
        fireEvent.change(screen.getByRole("textbox", { name: "Compute name" }), { target: { value: "Production" } });
        fireEvent.click(screen.getByRole("button", { name: "Create Compute" }));

        expect(await screen.findByText(command)).toBeTruthy();
        expect(mocks.createCompute).toHaveBeenCalledWith({ name: "Production" });
        expect(screen.queryByText(/Highly available|Control Server/)).toBeNull();
        expect(screen.getByText("Run this on the first Server of Production.")).toBeTruthy();
        await poll();
        expect(mocks.install).toHaveBeenCalledWith("compute-1", "FP-AAAA");
        expect(screen.getByText("Waiting for the installer…")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Open Compute" })).toBeNull();

        mocks.install.mockResolvedValue(installed);
        await poll();
        expect(await screen.findByText("home-vm-1 is installed")).toBeTruthy();
        // Once for the new Compute, once for its installed Server.
        expect(computesInvalidated()).toBe(2);
        fireEvent.click(screen.getByRole("button", { name: "Open Compute" }));
        expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/compute/compute-1" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("shows each step while the installer runs, and starts over on close", async () => {
        mocks.createCompute.mockResolvedValue({
            computeId: "compute-2",
            computeName: "Edge",
            installerCommand: command,
            setupCode: "FP-AAAA",
        });
        mocks.install.mockResolvedValue({
            steps: [
                { step: "preflight", state: "SUCCEEDED", detail: null },
                { step: "enroll", state: "RUNNING", detail: null },
            ],
            serverName: null,
        });
        renderWithApi(
            <ConnectComputeDialog>
                <button type="button">Connect</button>
            </ConnectComputeDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Compute name" }), { target: { value: "Edge" } });
        fireEvent.click(screen.getByRole("button", { name: "Create Compute" }));
        await screen.findByText(command);
        await poll();
        expect((await screen.findByRole("list", { name: "Install progress" })).textContent).toBe(
            "Check the ServerJoin the Compute",
        );
        // The list says where the install is; no "Waiting for the installer…" beside it.
        expect(screen.queryByText("Waiting for the installer…")).toBeNull();
        fireEvent.click(footerClose());
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        expect((screen.getByRole("textbox", { name: "Compute name" }) as HTMLInputElement).value).toBe("");
    });
});

describe("AddServerDialog", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
    });
    const renderDialog = () => renderWithApi(<AddServerDialog computeId="compute-1" computeName="Production" />);

    it("asks for the new Server's roles and the ports they need, then makes the command for them", async () => {
        mocks.createServerSetup.mockResolvedValue({
            computeId: "compute-1",
            installerCommand: command,
            setupCode: "FP-AAAA",
        });
        mocks.install.mockResolvedValue({ steps: [], serverName: null });
        renderDialog();
        fireEvent.click(screen.getByRole("button", { name: "Add Server" }));
        expect(screen.getByRole("dialog", { name: "Add Server to Production" })).toBeTruthy();
        expect(screen.getByText("Requirements")).toBeTruthy();
        expect(screen.getByText("Runs Apps, and serves the Compute's domains on ports 80 and 443.")).toBeTruthy();
        expect(
            screen.getByText("TCP 80 and 443 and UDP 443 free, and open to the internet for web traffic"),
        ).toBeTruthy();
        expect(mocks.createServerSetup).not.toHaveBeenCalled();
        const publicPorts =
            "The Apps' public TCP and UDP ports open to the internet: 10000 to 65535, unless one asks for its own";
        expect(screen.getByText(publicPorts)).toBeTruthy();
        expect(screen.queryByText(/Control Server|Highly available|Standard/)).toBeNull();

        // A Server may run Apps without taking web traffic.
        fireEvent.click(screen.getByRole("combobox", { name: "Roles" }));
        await act(async () => fireEvent.click(await screen.findByRole("option", { name: "Apps" })));
        expect(screen.getByText("Runs Apps, and serves no web traffic.")).toBeTruthy();
        expect(screen.queryByText(publicPorts)).toBeNull();

        fireEvent.click(screen.getByRole("combobox", { name: "Roles" }));
        await act(async () => fireEvent.click(await screen.findByRole("option", { name: "Builds" })));
        expect(screen.getByText("Runs builds and no Apps, and serves no web traffic.")).toBeTruthy();
        expect(screen.getByText("TCP 80 and 443 and UDP 443 free")).toBeTruthy();
        // BuildKit's cache shares the root with the Volumes' loop file, so a Builds Server keeps a larger reserve.
        expect(
            screen.getByText(
                "2 CPUs, 4 GB memory, at least 60 GiB free on an ext4 or XFS root disk, more on a larger disk",
            ),
        ).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Show command" }));

        expect(await screen.findByText(command)).toBeTruthy();
        expect(mocks.createServerSetup).toHaveBeenCalledWith("compute-1", ["build"]);
        expect(screen.getByText("FP-AAAA")).toBeTruthy();
        expect(
            screen.getByText(
                "Paste the setup code when the installer asks for it. It installs one Server within 1 hour.",
            ),
        ).toBeTruthy();
        expect(screen.getByText("Waiting for the installer…")).toBeTruthy();

        mocks.createServerSetup.mockResolvedValue({
            computeId: "compute-1",
            installerCommand: command,
            setupCode: "FP-BBBB",
        });
        fireEvent.click(screen.getByRole("button", { name: "New setup code" }));
        expect(await screen.findByText("FP-BBBB")).toBeTruthy();
        await poll();
        expect(mocks.install).toHaveBeenLastCalledWith("compute-1", "FP-BBBB");
        expect(mocks.createServerSetup).toHaveBeenLastCalledWith("compute-1", ["build"]);
    });

    it("shows the installer's progress with the reason a step failed", async () => {
        mocks.createServerSetup.mockResolvedValue({
            computeId: "compute-1",
            installerCommand: command,
            setupCode: "FP-AAAA",
        });
        mocks.install.mockResolvedValue({
            steps: [{ step: "preflight", state: "FAILED", detail: "Ports: 80/tcp already bound, …" }],
            serverName: null,
        });
        renderDialog();
        fireEvent.click(screen.getByRole("button", { name: "Add Server" }));
        fireEvent.click(screen.getByRole("button", { name: "Show command" }));
        await screen.findByText(command);
        await poll();
        // The refetch settles before React commits its render: wait for what it shows.
        expect(await screen.findByText("Check the Server")).toBeTruthy();
        expect(await screen.findByText("Ports: 80/tcp already bound, …")).toBeTruthy();
        expect(await screen.findByRole("button", { name: "New setup code" })).toBeTruthy();
    });

    it("confirms the new Server installed, and stops following it", async () => {
        mocks.createServerSetup.mockResolvedValue({
            computeId: "compute-1",
            installerCommand: command,
            setupCode: "FP-AAAA",
        });
        mocks.install.mockResolvedValue(installed);
        renderDialog();
        fireEvent.click(screen.getByRole("button", { name: "Add Server" }));
        fireEvent.click(screen.getByRole("button", { name: "Show command" }));
        await screen.findByText(command);
        await poll();
        expect(await screen.findByText("home-vm-1 is installed")).toBeTruthy();
        expect(screen.getByRole("list", { name: "Install progress" }).textContent).toBe("Installed");
        expect(screen.queryByRole("button", { name: "New setup code" })).toBeNull();
        expect(computesInvalidated()).toBe(1);
        const reads = mocks.install.mock.calls.length;
        fireEvent.click(footerClose());
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await poll();
        expect(mocks.install.mock.calls.length).toBe(reads);
    });
});

describe("RemoveServerDialog", () => {
    it("requires the Server name and removes it with the chosen data handling", async () => {
        mocks.removeServer.mockResolvedValue({ status: "success" });
        renderWithApi(
            <RemoveServerDialog computeId="compute-1" serverName="worker-2">
                <button type="button">Remove</button>
            </RemoveServerDialog>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        expect(screen.getByText(/^Starts its Apps and Cron jobs on other Servers before they stop here/)).toBeTruthy();
        const remove = screen.getByRole("button", { name: "Remove Server" });
        expect(remove.hasAttribute("disabled")).toBe(true);
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "worker-2" } });
        fireEvent.click(screen.getByRole("checkbox", { name: /Also wipe Replicated volume data/ }));
        fireEvent.click(remove);
        await waitFor(() => expect(mocks.removeServer).toHaveBeenCalledWith("compute-1", "worker-2", true));
        await waitFor(() => expect(computesInvalidated()).toBe(1));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
});

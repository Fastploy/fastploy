import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { securityContracts } from "@/shared/contracts/app/security";
import type { ComputeLockdownView } from "@/shared/model/compute-lockdown.model";

const mocks = vi.hoisted(() => ({ fromMutation: vi.fn(), confirm: vi.fn() }));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
}));

import LockdownSettings from "./lockdown-settings";
import { callsTo, computeSecurity, renderWithApi } from "./security-test.utils";

/** The settings, with the Compute's security reads answering its `view`, and changes accepted. */
function render(ui: ReactElement<{ view: ComputeLockdownView }>) {
    return renderWithApi(ui, (api) => {
        api.answer(securityContracts.getComputeSecurity, computeSecurity({ lockdown: ui.props.view }));
        api.answer(securityContracts.saveLockdown, undefined);
        api.answer(securityContracts.reapplyLockdown, undefined);
    });
}

const view = (overrides: Partial<ComputeLockdownView> = {}): ComputeLockdownView => ({
    lockdown: "STANDARD",
    servers: [
        {
            nodeId: "node-1",
            name: "test-bed-1",
            status: "APPLIED",
            at: new Date(Date.now() - 120_000).toISOString(),
            error: null,
            sshPasswordKept: false,
        },
        {
            nodeId: "node-2",
            name: "test-bed-2",
            status: "FAILED",
            at: new Date(Date.now() - 60_000).toISOString(),
            error: "SSH: OpenSSH refused the lockdown settings",
            sshPasswordKept: true,
        },
        { nodeId: "node-3", name: "new", status: "UPDATE_AGENT", at: null, error: null, sshPasswordKept: false },
    ],
    rules: [],
    serverOptions: [],
    ...overrides,
});

beforeEach(() => {
    mocks.fromMutation.mockImplementation((run: () => unknown) => Promise.resolve(run()));
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
});

it("shows the chosen lockdown and how each Server applied it", () => {
    render(<LockdownSettings computeId="compute-1" reported={[]} view={view()} />);

    expect((screen.getByRole("radio", { name: /^Standard/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("radio", { name: /^Strict/ }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText("Recommended")).toBeTruthy();
    expect(screen.getByText("Applied").parentElement?.textContent).toBe("Applied on test-bed-1 · 2 minutes ago");
    expect(screen.getByText("Failed").parentElement?.textContent).toBe(
        "test-bed-2FailedSSH: OpenSSH refused the lockdown settings",
    );
    expect(screen.getByText(/SSH still accepts passwords: no account has an SSH key yet\./).textContent).toBe(
        "test-bed-2: SSH still accepts passwords: no account has an SSH key yet.",
    );
    expect(screen.getByText("Waiting for Fastploy OS update")).toBeTruthy();
    expect(screen.getByText("Firewall on, SSH keys only, safe network defaults.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

it("offers Save only after a change, and Discard puts the saved lockdown back", () => {
    render(<LockdownSettings computeId="compute-1" reported={[]} view={view()} />);

    fireEvent.click(screen.getByRole("radio", { name: /^Off/ }));
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect((screen.getByRole("radio", { name: /^Standard/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

it("says what SSH does on the Servers, from their reports", () => {
    const reported = (ssh: "OFF" | "KEYS_ONLY" | null) => ({
        nodeId: "node-1",
        name: "test-bed-1",
        publicIpv4: null,
        status: "REPORTED" as const,
        install: null,
        receivedAt: null,
        scannedAt: null,
        openTcpPorts: null,
        ssh,
        checking: false,
        score: 100,
        state: "PROTECTED" as const,
        findings: [],
        summary: null,
    });
    render(
        <LockdownSettings
            computeId="compute-1"
            view={view()}
            reported={[reported("OFF"), { ...reported("OFF"), nodeId: "node-2" }]}
        />,
    );
    expect(screen.getByText("SSH: off on 2 of 2 Servers")).toBeTruthy();
    cleanup();

    render(<LockdownSettings computeId="compute-1" view={view()} reported={[reported(null)]} />);
    expect(screen.queryByText(/^SSH: (off|keys only|not reported)/)).toBeNull();
});

it("says once that every Server applied the lockdown", () => {
    const applied = view().servers[0];
    render(
        <LockdownSettings
            computeId="compute-1"
            reported={[]}
            view={view({ servers: [applied, { ...applied, nodeId: "node-2" }] })}
        />,
    );
    expect(screen.getByText("Applied").parentElement?.textContent).toBe("Applied on every Server · 2 minutes ago");
});

it("has nothing to re-apply before a Server joins", () => {
    render(<LockdownSettings computeId="compute-1" reported={[]} view={view({ servers: [] })} />);
    expect(screen.queryByRole("button", { name: "Re-apply" })).toBeNull();
});

it("saves another lockdown, asking first before Strict turns SSH off", async () => {
    const { api } = render(<LockdownSettings computeId="compute-1" reported={[]} view={view()} />);
    const saved = () => callsTo(api, securityContracts.saveLockdown).map(({ params, body }) => ({ params, body }));

    fireEvent.click(screen.getByRole("radio", { name: /^Off/ }));
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(mocks.confirm).not.toHaveBeenCalled();
    await waitFor(() => expect(saved()).toEqual([{ params: { computeId: "compute-1" }, body: { lockdown: "OFF" } }]));

    fireEvent.click(screen.getByRole("radio", { name: /^Strict/ }));
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(mocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
            title: "Turn off SSH on every Server?",
            description: "Make sure you can reach them another way, like Tailscale.",
        }),
    );
    expect(saved()).toHaveLength(1);

    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(saved().at(-1)?.body).toEqual({ lockdown: "STRICT" }));
});

it("re-applies, then reads the Security again while a Server is still applying, for two minutes at most", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const applying = view({
        servers: [
            {
                nodeId: "node-1",
                name: "test-bed-1",
                status: "APPLYING",
                at: null,
                error: null,
                sshPasswordKept: false,
            },
        ],
    });
    const { api } = render(<LockdownSettings computeId="compute-1" reported={[]} view={applying} />);
    const reads = () => callsTo(api, securityContracts.getComputeSecurity).length;
    await waitFor(() => expect(reads()).toBe(1));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(reads()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Re-apply" }));
    await waitFor(() => expect(callsTo(api, securityContracts.reapplyLockdown)).toHaveLength(1));
    expect(callsTo(api, securityContracts.reapplyLockdown)[0]?.params).toEqual({ computeId: "compute-1" });
    // The change makes the reads stale once, and then they come every few seconds while the Server applies.
    await waitFor(() => expect(reads()).toBe(2));
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(reads()).toBeGreaterThan(2);

    await act(() => vi.advanceTimersByTimeAsync(3 * 60_000));
    const settled = reads();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(reads()).toBe(settled);
});

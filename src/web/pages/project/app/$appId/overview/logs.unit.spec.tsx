import { focusManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";

const mocks = vi.hoisted(() => ({
    replicas: vi.fn(),
    toastError: vi.fn(),
    listeners: new Set<(state: unknown, previous: unknown) => void>(),
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useAppStatus: {
        subscribe: (listener: (state: unknown, previous: unknown) => void) => {
            mocks.listeners.add(listener);
            return () => mocks.listeners.delete(listener);
        },
    },
}));
vi.mock("@/web/components/custom/logs-streamed", () => ({
    default: ({
        replicas,
        lead,
        tools,
    }: {
        replicas?: { replicaId: string; name?: string; detail?: string }[];
        lead?: ReactNode;
        tools?: ReactNode;
    }) => (
        <>
            {lead}
            {replicas && (
                <div data-testid="live-logs">
                    {replicas.map(({ replicaId, name, detail }) => `${replicaId}=${name}@${detail}`).join(",")}
                </div>
            )}
            {tools}
        </>
    ),
}));
vi.mock("@/web/components/custom/logs-overlay", () => ({
    LogsDialog: ({ children, onOpenChange }: { children: ReactNode; onOpenChange: (open: boolean) => void }) => (
        <>
            {children}
            <button type="button" onClick={() => onOpenChange(true)}>
                Open dialog
            </button>
            <button type="button" onClick={() => onOpenChange(false)}>
                Close dialog
            </button>
        </>
    ),
}));
vi.mock("./shell-dialog", () => ({ ShellDialog: ({ children }: { children: ReactNode }) => children }));

import Logs from "./logs";

const app = createTestApp({ id: "app-proof", environmentId: "environment-proof" });
const live = [
    {
        replicaId: "postgres-running",
        serverName: "server-1",
        draining: false,
        phase: "RUNNING",
        ready: true,
        restarts: 0,
        serverReach: "CONNECTED" as const,
    },
];
const empty: typeof live = [];
let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: api.wrapper });
const changed = { appStatus: new Map([[app.id, {}]]) };
const unchanged = { appStatus: new Map() };
async function tick(ms: number) {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
}

describe("App Logs replica refresh", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mocks.replicas.mockReset().mockResolvedValue(empty);
        mocks.listeners.clear();
        api = createTestApi();
        // jsdom's page is hidden, and a hidden page reads nothing on an interval.
        focusManager.setFocused(true);
        // Each read of the App's Replicas answers what `mocks.replicas` gives at that moment.
        api.answer(appContracts.listAppReplicas, () => mocks.replicas());
    });
    afterEach(() => {
        cleanup();
        focusManager.setFocused(undefined);
        vi.useRealTimers();
    });

    it("discovers a first Replica that appears after the final status refresh without reloading", async () => {
        render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        await tick(0);
        expect(screen.getByText("No running Replicas")).toBeTruthy();
        act(() => {
            for (const listener of mocks.listeners) listener(changed, unchanged);
        });
        await tick(15_000);
        mocks.replicas.mockResolvedValue(live);
        // The next read comes 30 s after the last one, the status-triggered one.
        await tick(16_000);
        expect(screen.getByTestId("live-logs").textContent).toBe("postgres-running=Replica 1@server-1");
        expect(screen.getByRole("button", { name: "Open shell" })).toBeTruthy();
    });

    it("refreshes after a slow stale request consumed the status-triggered refreshes", async () => {
        const pending = Promise.withResolvers<typeof empty>();
        mocks.replicas.mockReturnValueOnce(pending.promise).mockResolvedValue(live);
        render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        act(() => {
            for (const listener of mocks.listeners) listener(changed, unchanged);
        });
        await tick(20_000);
        expect(mocks.replicas).toHaveBeenCalledTimes(1);
        await act(async () => pending.resolve(empty));
        await tick(31_000);
        expect(screen.getByTestId("live-logs").textContent).toBe("postgres-running=Replica 1@server-1");
    });

    it("stops replica polling and status timers when the Logs panel unmounts", async () => {
        const view = render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        await tick(0);
        act(() => {
            for (const listener of mocks.listeners) listener(changed, unchanged);
        });
        view.unmount();
        await tick(30_000);
        expect(mocks.replicas).toHaveBeenCalledTimes(1);
        expect(mocks.listeners.size).toBe(0);
    });

    it("rereads Replicas only when their count or the live deploy changes", async () => {
        render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        await tick(0);
        const status = (readyReplicas: number, resourceVersion: string) => ({
            appStatus: new Map([[app.id, { deploymentId: "d1", readyReplicas, resourceVersion }]]),
        });
        act(() => {
            for (const listener of mocks.listeners) listener(status(1, "2"), status(1, "1"));
        });
        await tick(1_000);
        expect(mocks.replicas).toHaveBeenCalledTimes(1);
        act(() => {
            for (const listener of mocks.listeners) listener(status(2, "3"), status(1, "2"));
        });
        await tick(1_000);
        expect(mocks.replicas).toHaveBeenCalledTimes(2);
    });

    it("streams the Replica in one place: the inline log closes while the fullscreen dialog is open", async () => {
        mocks.replicas.mockResolvedValue(live);
        render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        await tick(0);
        expect(screen.getByTestId("live-logs")).toBeTruthy();
        act(() => screen.getByRole("button", { name: "Open dialog" }).click());
        expect(screen.queryByTestId("live-logs")).toBeNull();
        act(() => screen.getByRole("button", { name: "Close dialog" }).click());
        expect(screen.getByTestId("live-logs")).toBeTruthy();
    });

    it("lists several Replicas, one on a lost Server as such, and keeps the shell from readers", async () => {
        mocks.replicas.mockResolvedValue([
            {
                replicaId: "api-1",
                serverName: "server-1",
                draining: false,
                phase: "RUNNING",
                ready: true,
                restarts: 0,
                serverReach: "LOST",
            },
            {
                replicaId: "api-2",
                serverName: "server-1",
                draining: false,
                phase: "PULLING",
                ready: false,
                restarts: 0,
                serverReach: "CONNECTED",
            },
        ]);
        render(<Logs app={app} role={RolePermissionEnum.READ} />);
        await tick(0);
        expect(screen.getByRole("combobox", { name: "Replica: All 2 Replicas" })).toBeTruthy();
        expect(screen.getByTestId("live-logs").textContent).toBe("api-1=Replica 1@server-1,api-2=Replica 2@server-1");
        expect(screen.getByRole("button", { name: "Fullscreen logs" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Open shell" })).toBeNull();
    });

    it("reads all Replicas at first, then the one picked with its shell, and all again once it goes away", async () => {
        vi.useRealTimers();
        const replica = (replicaId: string, serverName: string) => ({ ...live[0], replicaId, serverName });
        mocks.replicas.mockResolvedValue([replica("api-1", "fsn-1"), replica("api-2", "fsn-2")]);
        const view = render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        const all = await screen.findByRole("combobox", { name: "Replica: All 2 Replicas" });
        expect(screen.getByTestId("live-logs").textContent).toBe("api-1=Replica 1@fsn-1,api-2=Replica 2@fsn-2");
        expect(screen.queryByRole("button", { name: "Open shell" })).toBeNull();

        act(() => {
            all.focus();
            fireEvent.keyDown(all, { key: "ArrowDown" });
        });
        expect(screen.getByRole("option", { name: "All 2 Replicas" })).toBeTruthy();
        act(() => {
            fireEvent.click(screen.getByRole("option", { name: "Replica 2 · Running · fsn-2" }));
        });
        expect(screen.getByRole("combobox", { name: "Replica: Replica 2 · Running · fsn-2" })).toBeTruthy();
        expect(screen.getByTestId("live-logs").textContent).toBe("api-2=Replica 2@fsn-2");
        expect(screen.getByRole("button", { name: "Open shell" })).toBeTruthy();

        mocks.replicas.mockResolvedValue([replica("api-1", "fsn-1"), replica("api-3", "fsn-3")]);
        await act(async () => {
            for (const listener of mocks.listeners) listener(changed, unchanged);
        });
        await waitFor(() =>
            expect(screen.getByTestId("live-logs").textContent).toBe("api-1=Replica 1@fsn-1,api-3=Replica 2@fsn-3"),
        );
        expect(screen.getByRole("combobox", { name: "Replica: All 2 Replicas" })).toBeTruthy();
        view.unmount();
    });

    it("keeps the picker out of the way for one Replica", async () => {
        mocks.replicas.mockResolvedValue(live);
        render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        await tick(0);
        expect(screen.queryByRole("combobox")).toBeNull();
        expect(screen.getByRole("button", { name: "Open shell" })).toBeTruthy();
    });

    it("says Replicas could not be loaded, without a toast, and keeps polling until they load", async () => {
        mocks.replicas.mockResolvedValueOnce(new ApiProblem(503, { detail: "Compute is offline." }));
        render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        await tick(0);
        expect(screen.queryByRole("status", { name: "Loading logs" })).toBeNull();
        expect(within(screen.getByRole("alert")).getByRole("button", { name: "Try again" })).toBeTruthy();
        mocks.replicas.mockResolvedValueOnce(new ApiProblem(503, { detail: "Compute is offline." }));
        await tick(31_000);
        expect(mocks.replicas).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("alert")).toBeTruthy();
        expect(mocks.toastError).not.toHaveBeenCalled();
        mocks.replicas.mockResolvedValue(live);
        await tick(31_000);
        expect(screen.getByTestId("live-logs").textContent).toBe("postgres-running=Replica 1@server-1");
    });
});

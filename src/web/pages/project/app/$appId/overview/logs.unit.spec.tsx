import { focusManager } from "@tanstack/react-query";
import { act, cleanup, render as renderUi, screen, within } from "@testing-library/react";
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
    default: ({ replicaId, lead, tools }: { replicaId?: string; lead?: ReactNode; tools?: ReactNode }) => (
        <>
            {lead}
            {replicaId && <div data-testid="live-logs">{replicaId}</div>}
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
vi.mock("./terminal-overlay", () => ({ TerminalDialog: ({ children }: { children: ReactNode }) => children }));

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
        expect(screen.getByTestId("live-logs").textContent).toBe("postgres-running");
        expect(screen.getByRole("button", { name: "Terminal" })).toBeTruthy();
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
        expect(screen.getByTestId("live-logs").textContent).toBe("postgres-running");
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

    it("lists several Replicas, one on a lost Server as such, and keeps the terminal from readers", async () => {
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
        expect(screen.getByRole("combobox", { name: "Replica" }).textContent).toContain("Replica 1 · Server lost");
        expect(screen.getByTestId("live-logs").textContent).toBe("api-1");
        expect(screen.getByRole("button", { name: "Fullscreen logs" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
    });

    it("says Replicas could not be loaded, without a toast, and keeps polling until they load", async () => {
        mocks.replicas.mockResolvedValueOnce(new ApiProblem(503, { detail: "Compute is offline." }));
        render(<Logs app={app} role={RolePermissionEnum.READWRITE} />);
        await tick(0);
        expect(screen.queryByRole("status", { name: "Loading logs" })).toBeNull();
        expect(within(screen.getByRole("alert")).getByRole("button", { name: "Retry" })).toBeTruthy();
        mocks.replicas.mockResolvedValueOnce(new ApiProblem(503, { detail: "Compute is offline." }));
        await tick(31_000);
        expect(mocks.replicas).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("alert")).toBeTruthy();
        expect(mocks.toastError).not.toHaveBeenCalled();
        mocks.replicas.mockResolvedValue(live);
        await tick(31_000);
        expect(screen.getByTestId("live-logs").textContent).toBe("postgres-running");
    });
});

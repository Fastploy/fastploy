import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { computeContracts } from "@/shared/contracts/app/compute";
import type { SystemUpdateStepView, SystemUpdatesView } from "@/shared/model/system-updates.model";

const mocks = vi.hoisted(() => ({
    fromMutation: vi.fn(),
    confirm: vi.fn(),
    saveSettings: vi.fn(),
    startSystemUpdate: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
}));
// Radix Select needs layout APIs jsdom lacks; a native select exercises the same choices.
vi.mock("@/web/components/custom/filter-picker", () => {
    const Picker = ({
        label,
        hideLabel,
        value,
        onChange,
        choices,
    }: {
        label: string;
        hideLabel?: boolean;
        value: string;
        onChange: (value: string) => void;
        choices: { value: string; label: string }[];
    }) => (
        <span>
            {!hideLabel && <span>{label}</span>}
            <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
                {choices.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                        {choice.label}
                    </option>
                ))}
            </select>
        </span>
    );
    return { FilterPicker: Picker, SearchPicker: Picker };
});

import { TooltipProvider } from "@/web/components/ui/tooltip";
import SystemUpdates from "./system-updates";

const settings = {
    automaticSecurityUpdates: true,
    automaticRestarts: true,
    monthlyUpdates: true,
    restartDay: 0,
    restartHour: 3,
    timeZone: "America/New_York",
};

const view = (overrides: Partial<SystemUpdatesView> = {}): SystemUpdatesView => ({
    settings,
    nextWindow: "2026-09-27T07:00:00.000Z",
    serverOptions: [
        { id: "app", name: "test-bed-2", roles: ["general"] },
        { id: "control", name: "test-bed-1", roles: ["general"] },
    ],
    kernelNotes: [],
    runs: [
        {
            id: "run-2",
            trigger: "WINDOW",
            requestedByEmail: null,
            state: "FAILED",
            lastError: "test-bed-2: exit status 100",
            createdAt: new Date(Date.now() - 3_600_000).toISOString(),
            finishedAt: null,
            steps: [
                {
                    id: "step-1",
                    serverName: "test-bed-2",
                    action: "UPDATE_ALL",
                    state: "FAILED",
                    kernelBefore: null,
                    kernelTarget: null,
                    error: "exit status 100",
                    output: "E: Could not get lock",
                    waitingFor: null,
                    finishedAt: null,
                },
                {
                    id: "step-2",
                    serverName: "test-bed-1",
                    action: "RESTART_IF_NEEDED",
                    state: "PENDING",
                    kernelBefore: null,
                    kernelTarget: null,
                    error: null,
                    output: null,
                    waitingFor: null,
                    finishedAt: null,
                },
                {
                    id: "step-3",
                    serverName: "test-bed-3",
                    action: "RESTART",
                    state: "CHECKING",
                    kernelBefore: "7.0.0-38-generic",
                    kernelTarget: "7.0.0-44-generic",
                    error: null,
                    output: null,
                    waitingFor: null,
                    finishedAt: null,
                },
            ],
        },
        {
            id: "run-1",
            trigger: "MANUAL",
            requestedByEmail: "owner@example.com",
            state: "COMPLETED",
            lastError: "a run-level error",
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
            finishedAt: null,
            steps: [],
        },
    ],
    ...overrides,
});

/** The Updates section with the API answering `updates`, once it has read them. */
async function renderUpdates(updates: SystemUpdatesView = view()) {
    const api = createTestApi();
    api.answer(computeContracts.getSystemUpdates, updates);
    api.answer(computeContracts.saveSystemUpdateSettings, ({ body }) => {
        mocks.saveSettings(body);
        return body;
    });
    api.answer(computeContracts.startSystemUpdate, ({ params, body }) => {
        const { action, serverId } = body as { action: string; serverId: string | null };
        mocks.startSystemUpdate(params.computeId, action, serverId);
        return undefined;
    });
    render(
        <TooltipProvider>
            <SystemUpdates computeId="compute-1" />
        </TooltipProvider>,
        { wrapper: api.wrapper },
    );
    await screen.findByText("Update now");
    return api;
}

beforeEach(() => {
    mocks.fromMutation.mockImplementation((run: () => unknown) => Promise.resolve(run()));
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
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

it("shows the settings, when the window next opens, and what each run did on each Server", async () => {
    await renderUpdates();

    expect(screen.getByText("Next restart window: Sunday 27 Sep, 03:00 (America/New_York)")).toBeTruthy();
    expect(screen.getByText("Automatic security updates")).toBeTruthy();
    expect(screen.getByText("Day")).toBeTruthy();
    expect(screen.getAllByText("Restart window")).toHaveLength(2);
    expect(screen.getByText("Started by owner@example.com")).toBeTruthy();
    expect(screen.getAllByText("Install all updates")).toHaveLength(2);
    expect(screen.getByText("exit status 100")).toBeTruthy();
    expect(screen.queryByText("test-bed-2: exit status 100")).toBeNull();
    expect(screen.getByText("a run-level error")).toBeTruthy();
    expect(screen.getByText("E: Could not get lock")).toBeTruthy();
    // A restart says which kernel it boots, and that the Server is being checked before it takes Apps again.
    expect(screen.getByText("Kernel 7.0.0-38-generic → 7.0.0-44-generic")).toBeTruthy();
    expect(screen.getByText("Checking")).toBeTruthy();
    // The failed run ended before test-bed-1's restart had its turn.
    expect(screen.getByText("Did not run")).toBeTruthy();
    expect(screen.queryByText("Waiting")).toBeNull();
});

it("says what a restart waits for while Apps move to other Servers, and when they start again", async () => {
    const step = (
        id: string,
        state: SystemUpdateStepView["state"],
        waitingFor: string | null,
    ): SystemUpdateStepView => ({
        id,
        serverName: id,
        action: "RESTART",
        state,
        kernelBefore: null,
        kernelTarget: null,
        error: null,
        output: null,
        waitingFor,
        finishedAt: null,
    });
    await renderUpdates(
        view({
            runs: [
                {
                    id: "run-3",
                    trigger: "WINDOW",
                    requestedByEmail: null,
                    state: "RUNNING",
                    lastError: null,
                    createdAt: new Date().toISOString(),
                    finishedAt: null,
                    steps: [
                        step("app-1", "SETTLING", null),
                        step("app-2", "PENDING", "Starting web on other Servers before it stops here."),
                    ],
                },
            ],
        }),
    );
    expect(screen.getByText("Starting Apps")).toBeTruthy();
    expect(screen.getByText("Starting web on other Servers before it stops here.")).toBeTruthy();
});

it("says which kernel did not boot on a Server, and only when one did not", async () => {
    const note =
        "Kernel 7.0.0-45-generic didn't boot on test-bed-2; it keeps running kernel 7.0.0-44-generic. Restart it to try 7.0.0-45-generic again.";
    await renderUpdates(view({ kernelNotes: [note] }));
    expect(screen.getByText(note)).toBeTruthy();
    cleanup();

    await renderUpdates();
    expect(screen.queryByText("Kernels that did not boot")).toBeNull();
});

it("shows UTC, the default time zone, as chosen", async () => {
    await renderUpdates(view({ settings: { ...settings, timeZone: "UTC" } }));
    expect(screen.getByText("UTC")).toBeTruthy();
    expect(screen.queryByText("Choose a time zone")).toBeNull();
});

it("hides the window without restarts or monthly updates, and says when nothing ran yet", async () => {
    await renderUpdates(
        view({
            nextWindow: null,
            settings: { ...settings, automaticRestarts: false, monthlyUpdates: false },
            runs: [],
        }),
    );
    expect(screen.getByText("No restart window set.")).toBeTruthy();
    expect(screen.queryByText("Day")).toBeNull();
    expect(screen.getByText("No updates yet")).toBeTruthy();
});

it("starts an install on every Server after confirming", async () => {
    await renderUpdates();

    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
    });
    expect(mocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
            title: "Install security updates now?",
            description: "Runs on every Server, one at a time.",
        }),
    );
    expect(mocks.startSystemUpdate).not.toHaveBeenCalled();

    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
    });
    expect(mocks.startSystemUpdate).toHaveBeenCalledWith("compute-1", "UPDATE_SECURITY", null);
});

it("warns that restarting the only Server takes its Apps down", async () => {
    await renderUpdates(view({ serverOptions: [{ id: "app", name: "test-bed-2", roles: ["general"] }] }));
    fireEvent.change(screen.getByLabelText("Update"), { target: { value: "RESTART" } });
    fireEvent.change(screen.getByLabelText("Servers"), { target: { value: "app" } });

    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
    });

    expect(mocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
            description: "test-bed-2 restarts. Apps are down for a few minutes.",
        }),
    );
    expect(mocks.startSystemUpdate).toHaveBeenCalledWith("compute-1", "RESTART", "app");
});

it("says Apps with Replicas on other Servers keep serving from them", async () => {
    await renderUpdates();
    fireEvent.change(screen.getByLabelText("Update"), { target: { value: "RESTART" } });
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
    });
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
            description:
                "Servers restart one at a time. Apps with Replicas on other Servers keep serving from them; the others are down for a few minutes.",
        }),
    );
    fireEvent.change(screen.getByLabelText("Servers"), { target: { value: view().serverOptions[0].id } });
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Start" }));
    });
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
            description: `${view().serverOptions[0].name} restarts. Apps with Replicas on other Servers keep serving from them; the others are down for a few minutes.`,
        }),
    );
});

it("counts only Apps Servers as places Apps keep serving from", async () => {
    const withBuildServer = view({
        serverOptions: [
            { id: "app", name: "test-bed-2", roles: ["general"] },
            { id: "build", name: "builder-1", roles: ["build"] },
        ],
    });
    await renderUpdates(withBuildServer);
    fireEvent.change(screen.getByLabelText("Update"), { target: { value: "RESTART" } });
    const describe = async (target: string) => {
        fireEvent.change(screen.getByLabelText("Servers"), { target: { value: target } });
        mocks.confirm.mockResolvedValueOnce(false);
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Start" }));
        });
        return mocks.confirm.mock.lastCall?.[0].description;
    };

    expect(await describe("app")).toBe("test-bed-2 restarts. Apps are down for a few minutes.");
    expect(await describe("build")).toBe("builder-1 restarts. It runs no Apps.");
    expect(await describe("every")).toBe("Servers restart one at a time. Apps are down for a few minutes.");
});

it("reads the runs again while one is going, and stops starting new ones", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const running = view();
    running.runs[0] = { ...running.runs[0], state: "RUNNING" };
    const api = await renderUpdates(running);

    expect((screen.getByRole("button", { name: "An update is running" }) as HTMLButtonElement).disabled).toBe(true);
    const reads = () => api.calls.filter(({ contract }) => contract === computeContracts.getSystemUpdates).length;
    expect(reads()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(reads()).toBe(2);
});

it("folds runs past the first five", async () => {
    const runs = Array.from({ length: 11 }, (_, index) => ({
        ...view().runs[1],
        id: `run-${index}`,
        requestedByEmail: `user-${index}@example.com`,
    }));
    await renderUpdates(view({ runs }));
    expect(screen.getAllByText(/user-\d+@example\.com/)).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Show all 11 runs" }));
    expect(screen.getAllByText(/user-\d+@example\.com/)).toHaveLength(11);
});

it("saves a changed setting, and puts the saved ones back on Discard", async () => {
    await renderUpdates();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Monthly updates" }));
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("Unsaved changes")).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: "Automatic security updates" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save changes" })));
    expect(mocks.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ automaticSecurityUpdates: !view().settings.automaticSecurityUpdates }),
    );
});

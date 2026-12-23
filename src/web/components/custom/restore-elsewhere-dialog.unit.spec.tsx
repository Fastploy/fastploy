import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";

const mocks = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("sonner", async (importOriginal) => ({
    ...(await importOriginal<typeof import("sonner")>()),
    toast: { success: mocks.success, error: vi.fn() },
}));
vi.mock("@/web/components/custom/choice-select", () => ({
    ChoiceSelect: ({
        value,
        options,
        onValueChange,
    }: {
        value: string | undefined;
        options: { value: string; label: string }[];
        onValueChange: (value: string) => void;
    }) => (
        <select aria-label="Restore on" value={value ?? ""} onChange={(event) => onValueChange(event.target.value)}>
            <option value="">Choose a Server</option>
            {options.map((option) => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </select>
    ),
}));

import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { ServerLossModel } from "@/shared/model/server-loss.model";
import { TimeZoneContext } from "@/web/lib/hooks/use-date-format";
import { RestoreElsewhereDialog } from "./restore-elsewhere-dialog";

const GIB = 1024 ** 3;
const lostAt = new Date("2026-12-07T14:05:00Z");
const loss = (patch: Partial<ServerLossModel> = {}): ServerLossModel => ({
    lostServer: { id: "server-a", name: "server-a", lostAt },
    refusal: null,
    apps: [{ id: "app-1", name: "shop" }],
    volumes: [
        {
            id: "volume-1",
            appName: "shop",
            containerMountPath: "/data",
            source: "VOLUME_BACKUP",
            backupAt: new Date("2026-12-07T03:30:00Z"),
            enlarged: null,
        },
    ],
    dataUpTo: new Date("2026-12-07T03:30:00Z"),
    lastCommitAt: null,
    window: "Writes made after 7 Dec 2026, 03:30:00 UTC are not in them. server-a was lost at 7 Dec 2026, 14:05:00 UTC; if it is only unreachable, it may still be taking writes, which are kept apart on it and never merged.",
    targets: [
        { id: "server-b", name: "server-b", roomBytes: 40 * GIB, refusal: null },
        { id: "server-c", name: "server-c", roomBytes: null, refusal: "server-c is not connected." },
    ],
    recovery: null,
    ...patch,
});

let api = createTestApi();

function open(timeZone = "UTC") {
    render(
        <TimeZoneContext value={{ choice: "local", localZone: timeZone, timeZone, choose: vi.fn() }}>
            <RestoreElsewhereDialog appId="app-1" appName="shop">
                <button type="button">Restore</button>
            </RestoreElsewhereDialog>
        </TimeZoneContext>,
        { wrapper: api.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
}

beforeEach(() => {
    api = createTestApi();
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("shows each Backup's time and the writes it cannot bring back, then restores on the Server chosen", async () => {
    const restored = vi.fn(() => ({ recoveryId: "recovery-1" }));
    api.answer(appContracts.getServerLoss, () => loss());
    api.answer(appContracts.restoreOnAnotherServer, restored);
    open();

    expect(await screen.findByText(/from its latest Volume Backup/)).toBeTruthy();
    expect(screen.getByText(/may still be taking writes, which are kept apart on it and never merged/)).toBeTruthy();
    expect(screen.queryByRole("option", { name: /server-c/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore on another Server" }));
    expect(await screen.findByText("Choose a Server.")).toBeTruthy();
    expect(restored).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("combobox", { name: "Restore on" }), { target: { value: "server-b" } });
    fireEvent.click(screen.getByRole("button", { name: "Restore on another Server" }));
    await waitFor(() => expect(restored).toHaveBeenCalledOnce());
    expect(restored).toHaveBeenCalledWith(
        expect.objectContaining({ params: { appId: "app-1" }, body: { serverId: "server-b" } }),
    );
    await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("Restoring on another Server", expect.anything()));
});

it("shows every time in the person's zone", async () => {
    api.answer(appContracts.getServerLoss, () => loss());
    open("Asia/Kolkata");

    expect(await screen.findByText(/from its latest Volume Backup \(7 Dec 2026, 09:00:00 GMT\+5:30\)/)).toBeTruthy();
    expect(screen.getByText(/Writes made after 7 Dec 2026, 09:00:00 GMT\+5:30 are not in them/)).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).not.toContain("UTC");
});

it("names the Apps restored together and a Volume that starts empty", async () => {
    api.answer(appContracts.getServerLoss, () =>
        loss({
            apps: [
                { id: "app-1", name: "shop" },
                { id: "app-2", name: "worker" },
            ],
            volumes: [
                {
                    id: "volume-2",
                    appName: "worker",
                    containerMountPath: "/cache",
                    source: "EMPTY",
                    backupAt: null,
                    enlarged: null,
                },
            ],
        }),
    );
    open();
    expect(await screen.findByText(/shop, worker start on the new Server together/)).toBeTruthy();
    expect(screen.getByText(/it has no Backup and starts empty/)).toBeTruthy();
});

it("says that a Volume gets larger when its restore needs more room than it has", async () => {
    const enlarged = "The Volume at /data takes 1.4 GB instead of 1 GB: its restore needs the room.";
    const [volume] = loss().volumes;
    assert.isDefined(volume);
    api.answer(appContracts.getServerLoss, () => loss({ volumes: [{ ...volume, enlarged }] }));
    open();
    expect(await screen.findByText(enlarged)).toBeTruthy();
});

it("says why the App cannot be restored now, and offers no Server", async () => {
    api.answer(appContracts.getServerLoss, () => loss({ refusal: "This App is already being restored." }));
    open();
    expect(await screen.findByText("This App is already being restored.")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore on another Server" })).toBeNull();
});

it("shows a failed read, never the earlier answer the App's page still holds", async () => {
    api.queryClient.setQueryData(keys.of(appContracts.getServerLoss, { params: { appId: "app-1" } }), loss());
    api.answer(appContracts.getServerLoss, () => new ApiProblem(500, { title: "Unavailable" }));
    open();
    expect(screen.queryByText(/from its latest Volume Backup/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    api.answer(appContracts.getServerLoss, () => loss());
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/from its latest Volume Backup/)).toBeTruthy();
});

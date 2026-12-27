import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";

const mocks = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("sonner", async (importOriginal) => ({
    ...(await importOriginal<typeof import("sonner")>()),
    toast: { success: mocks.success, error: vi.fn() },
}));

import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";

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
        <select aria-label="Move to" value={value ?? ""} onChange={(event) => onValueChange(event.target.value)}>
            <option value="">Choose a Server</option>
            {options.map((option) => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </select>
    ),
}));

import { appContracts } from "@/shared/contracts/app";
import type { VolumeMoveOptions } from "@/shared/contracts/app/app-storage";
import { MoveVolumeDialog } from "./move-volume-dialog";

const GIB = 1024 ** 3;
const volume = { id: "volume-1", containerMountPath: "/data" };
const options = (patch: Partial<VolumeMoveOptions> = {}): VolumeMoveOptions => ({
    volumes: [{ id: "volume-1", containerMountPath: "/data", appName: "shop" }],
    apps: [{ id: "app-1", name: "shop" }],
    serverName: "server-a",
    refusal: null,
    targets: [
        { id: "server-b", name: "server-b", roomBytes: 40 * GIB, refusal: null },
        { id: "server-c", name: "server-c", roomBytes: null, refusal: "server-c is not connected." },
    ],
    ...patch,
});

let api = createTestApi();

function open() {
    render(
        <MoveVolumeDialog volumeId={volume.id} name={volume.containerMountPath}>
            <button type="button">Move</button>
        </MoveVolumeDialog>,
        { wrapper: api.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
}

beforeEach(() => {
    api = createTestApi();
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("moves a Volume to the Server chosen, and says which Apps stop and which Servers cannot take it", async () => {
    const moved = vi.fn(() => ({ appId: "app-1" }));
    api.answer(appContracts.getVolumeMoveOptions, () => options());
    api.answer(appContracts.moveVolume, moved);
    open();

    expect(await screen.findByText("server-a")).toBeTruthy();
    expect(screen.getByText(/This App stops/)).toBeTruthy();
    expect(screen.getByText("server-c is not connected.")).toBeTruthy();
    // Submitting without a Server asks for one.
    fireEvent.click(screen.getByRole("button", { name: "Move Volume" }));
    expect(await screen.findByText("Choose a Server.")).toBeTruthy();
    expect(moved).not.toHaveBeenCalled();

    expect(screen.getByRole("option", { name: "server-b · 40 GB free" })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Move to" }), { target: { value: "server-b" } });
    fireEvent.click(screen.getByRole("button", { name: "Move Volume" }));
    await waitFor(() => expect(moved).toHaveBeenCalledOnce());
    expect(moved).toHaveBeenCalledWith(
        expect.objectContaining({ params: { volumeId: "volume-1" }, body: { serverId: "server-b" } }),
    );
    await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("Volume moving", expect.anything()));
});

it("lists every Volume and App that moves together", async () => {
    api.answer(appContracts.getVolumeMoveOptions, () =>
        options({
            volumes: [
                { id: "volume-1", containerMountPath: "/data", appName: "shop" },
                { id: "volume-2", containerMountPath: "/uploads", appName: "worker" },
            ],
            apps: [
                { id: "app-1", name: "shop" },
                { id: "app-2", name: "worker" },
            ],
        }),
    );
    open();
    expect(await screen.findByText(/These Volumes move together/)).toBeTruthy();
    expect(screen.getByText("/uploads")).toBeTruthy();
    expect(screen.getByText(/These Apps stop/)).toBeTruthy();
});

it("says why the Volume cannot move, and offers no Server", async () => {
    api.answer(appContracts.getVolumeMoveOptions, () => options({ refusal: "This Volume is already moving." }));
    open();
    expect(await screen.findByText("This Volume is already moving.")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Move Volume" })).toBeNull();
    const [close] = screen.getAllByRole("button", { name: "Close" }).filter((button) => button.textContent === "Close");
    fireEvent.click(close as HTMLElement);
    await waitFor(() => expect(screen.queryByText("This Volume is already moving.")).toBeNull());
});

it("says when no other Server can take the Volume", async () => {
    api.answer(appContracts.getVolumeMoveOptions, () => options({ targets: [] }));
    open();
    expect(await screen.findByText(/This Compute has no other Server/)).toBeTruthy();
});

it("shows why the options could not be read", async () => {
    api.answer(appContracts.getVolumeMoveOptions, new ApiProblem(404, { detail: "Volume not found." }));
    open();
    expect(await screen.findByRole("button", { name: "Close" })).toBeTruthy();
});

it("keeps the Servers to choose from when a later read fails", async () => {
    api.answer(appContracts.getVolumeMoveOptions, options());
    open();
    const servers = await screen.findByRole("dialog");
    const words = await screen.findAllByText(/server-b/);
    api.answer(appContracts.getVolumeMoveOptions, new ApiProblem(500, {}));
    await act(async () => api.queryClient.invalidateQueries());
    expect(servers.contains(words[0] as HTMLElement)).toBe(true);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("shows a failed read, never the Servers an earlier opening read", async () => {
    api.queryClient.setQueryData(
        keys.of(appContracts.getVolumeMoveOptions, { params: { volumeId: "volume-1" } }),
        options(),
    );
    api.answer(appContracts.getVolumeMoveOptions, () => new ApiProblem(500, { title: "Unavailable" }));
    open();
    expect(screen.queryByText("server-a")).toBeNull();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("server-a")).toBeNull();
});

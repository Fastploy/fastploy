import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";

const mocks = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/web/lib/states/zustand.states")>()),
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));

import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { RestorePoint } from "@/shared/contracts/app/app-storage";
import { restorePointDetail } from "./restore-points.utils";
import { RestorePointsDialog } from "./restore-points-dialog";

const volume = { id: "volume-1", containerMountPath: "/data" };
const point = (patch: Partial<RestorePoint>): RestorePoint => ({
    id: "point-1",
    kind: "RESTORE_POINT",
    label: null,
    state: "READY",
    sizeBytes: 1024,
    error: null,
    createdAt: new Date("2026-12-08T10:00:00Z"),
    ...patch,
});

let api = createTestApi();

function open(readonly = false) {
    render(
        <RestorePointsDialog volume={volume} readonly={readonly}>
            <button type="button">Restore points</button>
        </RestorePointsDialog>,
        { wrapper: api.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore points" }));
}

beforeEach(() => {
    api = createTestApi();
    mocks.confirm.mockResolvedValue(true);
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("lists a Volume's restore points, and saves a new one", async () => {
    const created = vi.fn(() => ({ id: "point-3" }));
    api.answer(appContracts.listRestorePoints, () => [
        point({ label: "Before the import" }),
        point({ id: "point-2", kind: "PRE_RESTORE", state: "PENDING" }),
    ]);
    api.answer(appContracts.createRestorePoint, created);
    open();

    expect(await screen.findByText("Before the import")).toBeTruthy();
    expect(screen.getByText("Saving")).toBeTruthy();
    expect(screen.getByText(/Saved before restore/)).toBeTruthy();
    // Only a saved restore point can be restored.
    const restores = screen.getAllByRole("button", { name: /^Restore \/data to/ }) as HTMLButtonElement[];
    expect(restores.map((button) => button.disabled)).toEqual([false, true]);

    fireEvent.click(screen.getByRole("button", { name: "Save restore point" }));
    await waitFor(() => expect(created).toHaveBeenCalledOnce());
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ params: { volumeId: "volume-1" }, body: {} }));
});

it("shows what an upgrade saved, which only Undo upgrade brings back", async () => {
    api.answer(appContracts.listRestorePoints, () => [point({ kind: "PRE_UPGRADE" })]);
    open();
    expect(await screen.findByText("Saved before upgrade, for Undo upgrade")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^(Restore \/data to|Delete the restore point)/ })).toBeNull();
});

it("restores a Volume only once someone confirmed it, saying Undo restore keeps every write", async () => {
    const restored = vi.fn(() => undefined);
    api.answer(appContracts.listRestorePoints, () => [point({})]);
    api.answer(appContracts.restoreRestorePoint, restored);
    open();
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(await screen.findByRole("button", { name: /^Restore \/data to/ }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    expect(restored).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /^Restore \/data to/ }));

    await waitFor(() => expect(restored).toHaveBeenCalledOnce());
    expect(mocks.confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
            description: expect.stringContaining("brings back everything the App wrote until it stopped"),
            destructive: true,
        }),
    );
    expect(restored).toHaveBeenCalledWith(expect.objectContaining({ params: { snapshotId: "point-1" } }));
});

it("folds the Server's own words of a failed restore point under Technical details", async () => {
    api.answer(appContracts.listRestorePoints, () => [point({ state: "FAILED", error: "fsfreeze: exit status 1" })]);
    open();

    expect(await screen.findByText("The Server couldn't save it. Save a restore point again.")).toBeTruthy();
    const details = screen.getByText("Technical details").closest("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("fsfreeze: exit status 1");
});

it("deletes a restore point once confirmed", async () => {
    const deleted = vi.fn(() => undefined);
    api.answer(appContracts.listRestorePoints, () => [point({})]);
    api.answer(appContracts.deleteRestorePoint, deleted);
    open();

    fireEvent.click(await screen.findByRole("button", { name: /^Delete the restore point of/ }));

    await waitFor(() => expect(deleted).toHaveBeenCalledOnce());
});

it("shows people who can only read the App the restore points, without actions", async () => {
    api.answer(appContracts.listRestorePoints, () => []);
    open(true);

    expect(await screen.findByText("No restore points yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save restore point" })).toBeNull();
});

it("says a restore point could not be saved in plain words, never the Server's own", () => {
    const failed = "The Server couldn't save it. Save a restore point again.";
    expect(restorePointDetail(point({ state: "FAILED", error: "fsfreeze: exit status 1" }), "now")).toBe(failed);
    expect(restorePointDetail(point({ state: "FAILED" }), "now")).toBe(failed);
    expect(restorePointDetail(point({ label: "Nightly" }), "8 Dec 2026")).toBe("Restore point · 8 Dec 2026");
});

it("keeps the restore points listed when a later read fails", async () => {
    api.answer(appContracts.listRestorePoints, () => [point({ state: "FAILED", error: "fsfreeze: exit status 1" })]);
    open();
    expect(await screen.findByText("Technical details")).toBeTruthy();
    api.answer(appContracts.listRestorePoints, new ApiProblem(500, {}));
    await act(async () => api.queryClient.invalidateQueries());
    expect(screen.getByText("fsfreeze: exit status 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

import type { AppVolume } from "@prisma/client";
import { cleanup, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(),
    removal: vi.fn(),
    usage: vi.fn(),
    remove: vi.fn(),
    download: vi.fn(),
}));
vi.mock("@/web/lib/states/zustand.states", async (importOriginal) => ({
    // The dialog host fastploy.yaml's save choice opens in stays real.
    ...(await importOriginal<typeof import("@/web/lib/states/zustand.states")>()),
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromAction: (action: () => Promise<unknown>) => action(),
        fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined),
    },
}));

import { appContracts } from "@/shared/contracts/app";

vi.mock("./storage-edit-overlay", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("./shared-storage-edit-overlay", () => ({ default: ({ children }: { children: ReactNode }) => children }));

import StorageList from "./storages";

const volume = (patch: Partial<AppVolume>) =>
    ({
        id: "own",
        containerMountPath: "/data",
        size: 100,
        sharedAccess: true,
        shareWithOtherApps: true,
        sharedVolumeId: null,
        ...patch,
    }) as AppVolume;
const createApp = () =>
    createTestApp({
        appVolumes: [
            volume({}),
            volume({
                id: "attached",
                containerMountPath: "/shared",
                sharedVolumeId: "original",
                shareWithOtherApps: false,
            }),
        ],
    });
const openWindow = vi.fn();
const removal = { takesLastBackup: true, backups: 2, keptUntil: new Date("2026-12-18T10:00:00Z") };

/** The fake routes answer `{ status, data }` or `{ status: "error", message }`. */
let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: api.wrapper });

function renderList(readonly = false, app = createApp()) {
    render(
        <TooltipProvider>
            <StorageList app={app} readonly={readonly} />
        </TooltipProvider>,
    );
}

beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    api = createTestApi();
    api.answer(
        appContracts.getAppVolumeUsage,
        settingRoute((_body, appId) => mocks.usage(appId)),
    );
    api.answer(appContracts.deleteVolume, async ({ params, query }) => {
        await mocks.remove(params.volumeId, query?.withoutLastBackup);
        return { appId: "demo-app", detached: false, deleted: true };
    });
    mocks.removal.mockReturnValue(removal);
    api.answer(appContracts.getVolumeRemoval, () => mocks.removal());
    api.answer(appContracts.getPreparedDownload, { state: "READY", receivedBytes: 5, error: null });
    api.answer(appContracts.downloadVolumeData, async ({ params }) => ({
        ticket: (await mocks.download(params.volumeId)).data,
    }));
    vi.stubGlobal("open", openWindow);
    mocks.usage.mockResolvedValue({
        status: "success",
        data: [
            { volumeId: "own", usedBytes: 26_214_400 },
            { volumeId: "original", usedBytes: 0 },
        ],
    });
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

it("shows usage, sharing and the actions each Volume allows", async () => {
    renderList();
    expect(await screen.findByText("25 MB used (25%)")).toBeTruthy();
    const [own, attached] = screen.getAllByRole("listitem");
    expect(within(own).getByText("Shareable")).toBeTruthy();
    expect(within(own).getByText(/· All replicas$/)).toBeTruthy();
    expect(within(own).getByRole("button", { name: "Download /data" })).toBeTruthy();
    expect(within(own).getByRole("button", { name: "Delete /data" })).toBeTruthy();
    expect((within(own).getByRole("button", { name: "Move /data" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(attached).getByText("Attached")).toBeTruthy();
    // An attached Volume moves with its original.
    expect(within(attached).queryByRole("button", { name: "Move /shared" })).toBeNull();
    expect(within(attached).queryByRole("button", { name: "Download /shared" })).toBeNull();
    expect((within(attached).getByRole("button", { name: "Edit /shared" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(attached).getByRole("button", { name: "Detach /shared" })).toBeTruthy();
});

it("shows the size a restore enlarged a Volume to, and its usage of that size", async () => {
    renderList(false, createTestApp({ appVolumes: [volume({ imageSize: 125 })] }));
    expect(await screen.findByText("25 MB used (20%)")).toBeTruthy();
    expect(screen.getByText(/125 MB, enlarged from 100 MB by a restore/)).toBeTruthy();
});

it("only offers downloads to readers", async () => {
    mocks.usage.mockResolvedValue({ status: "error" });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    renderList(true);
    await waitFor(() => expect(mocks.usage).toHaveBeenCalledWith("demo-app"));
    expect(screen.getByRole("button", { name: "Download /data" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Edit|Delete|Detach|Move/ })).toBeNull();
    expect(screen.queryByText(/used \(/)).toBeNull();
});

describe("deleting a Volume", () => {
    const deleteButton = () => within(screen.getByRole("dialog")).getByRole("button", { name: "Delete Volume" });
    const typePath = (path: string) =>
        fireEvent.change(within(screen.getByRole("dialog")).getByRole("textbox"), { target: { value: path } });

    it("says a last Backup is taken and until when its Backups restore, and asks for the path", async () => {
        renderList();
        fireEvent.click(screen.getByRole("button", { name: "Delete /data" }));
        expect(
            await screen.findByText(
                "Fastploy takes a last Backup first. Then its data and restore points are deleted on the next deploy. Its Backups stay restorable on the Backups page until 18 Dec 2026.",
            ),
        ).toBeTruthy();
        typePath("/dat");
        expect((deleteButton() as HTMLButtonElement).disabled).toBe(true);
        typePath("/data");
        fireEvent.click(deleteButton());
        await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("own", "false"));
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it.each([
        [0, "It has no Backups, so this can't be undone."],
        [3, "Whatever it stored since its latest Backup is gone for good."],
    ])("says what is lost without a last Backup, with %i kept", async (backups, words) => {
        mocks.removal.mockReturnValue({ ...removal, takesLastBackup: false, backups });
        renderList();
        fireEvent.click(screen.getByRole("button", { name: "Delete /data" }));
        const said = (await screen.findByText(/^Its data and restore points/)).textContent;
        expect(said).toContain(words);
        expect(said?.includes("stay restorable")).toBe(backups > 0);
    });

    it("says why a Volume was kept, and then deletes it without a last Backup", async () => {
        const failed = volume({ deletionError: "The last Backup failed: no space left." });
        renderVolumes([failed]);
        expect(screen.getByText("Not deleted")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Delete /data" }));
        fireEvent.click(await screen.findByRole("checkbox", { name: "Delete without a last Backup" }));
        expect(screen.queryByText(/Fastploy takes a last Backup/)).toBeNull();
        typePath("/data");
        fireEvent.click(deleteButton());
        await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("own", "true"));
    });

    it("offers no second deletion while the last Backup is taken", () => {
        renderVolumes([volume({ deletionRequestedAt: new Date("2026-12-11T10:00:00Z") })]);
        expect(screen.getByText("Taking a last Backup")).toBeTruthy();
        expect((screen.getByRole("button", { name: "Delete /data" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("detaches an attached Volume once confirmed", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        renderList();
        fireEvent.click(screen.getByRole("button", { name: "Detach /shared" }));
        await waitFor(() =>
            expect(mocks.confirm).toHaveBeenLastCalledWith(
                expect.objectContaining({ title: "Detach /shared?", okButton: "Detach Volume" }),
            ),
        );
        expect(mocks.remove).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Detach /shared" }));
        await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("attached", "false"));
    });
});

it("prepares a Volume's data, then offers it behind a link no browser blocks", async () => {
    const packed = Promise.withResolvers<{ status: string; data: string }>();
    mocks.download.mockReturnValue(packed.promise);
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Download /data" }));
    const preparing = await screen.findByRole("button", { name: "Preparing /data…" });
    expect((preparing as HTMLButtonElement).disabled).toBe(true);
    packed.resolve({ status: "success", data: "ticket" });
    const file = await screen.findByRole("link", { name: "Save file of /data" });
    expect(file.getAttribute("href")).toBe("/api/volume-data-download?ticket=ticket");
    expect(openWindow).not.toHaveBeenCalled();
    expect(mocks.download).toHaveBeenCalledWith("own");
});

it("marks a Volume one replica mounts, since the App stops briefly on every deploy", async () => {
    renderList();
    await waitFor(() => expect(mocks.usage).toHaveBeenCalled());
    expect(screen.queryByText("Brief downtime on deploy")).toBeNull();
    cleanup();

    renderVolumes([volume({ sharedAccess: false })]);
    expect(await screen.findByText("Brief downtime on deploy")).toBeTruthy();
    expect(screen.getByText(/· One replica$/)).toBeTruthy();
});

it("says files are lost on restart when there are no Volumes", () => {
    renderVolumes([]);
    expect(screen.getByText("No Volumes. Files are lost on restart.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Attach Volume" })).toBeTruthy();
});

it("keeps adding, editing and deleting Volumes fastploy.yaml sets", () => {
    renderManaged(
        <TooltipProvider>
            <StorageList app={createTestApp({ appVolumes: [volume({})] })} readonly={false} />
        </TooltipProvider>,
        ["appVolumes"],
        { wrapper: api.wrapper },
    );
    expect(screen.getByRole("button", { name: /Add Volume/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Attach Volume" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit /data" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete /data" })).toBeTruthy();
});

function renderVolumes(volumes: AppVolume[], readonly = false) {
    render(
        <TooltipProvider>
            <StorageList app={createTestApp({ appVolumes: volumes })} readonly={readonly} />
        </TooltipProvider>,
    );
}

it("says while a Volume's image is made or grown on its Server, and why it could not be", async () => {
    renderVolumes([
        volume({ id: "a", containerMountPath: "/a", state: "CREATING" }),
        volume({ id: "b", containerMountPath: "/b", state: "RESIZING" }),
        volume({ id: "c", containerMountPath: "/c", state: "FAILED", stateError: "No room on web-1." }),
        volume({ id: "d", containerMountPath: "/d", state: "READY", stateError: "The image did not grow." }),
        volume({ id: "e", containerMountPath: "/e", state: "READY" }),
    ]);
    const [creating, growing, failed, notGrown, ready] = screen.getAllByRole("listitem");
    expect(within(creating).getByText("Creating")).toBeTruthy();
    expect(within(growing).getByText("Growing")).toBeTruthy();
    expect(within(failed).getByText("Not created")).toBeTruthy();
    expect(within(notGrown).getByText("Not grown")).toBeTruthy();
    expect(within(ready).queryByText(/Creating|Growing|Not created|Not grown/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Replicated/ })).toBeNull();
});

it("marks a Volume moving to another Server, and offers no second move", () => {
    renderVolumes([
        volume({ id: "a", containerMountPath: "/a", state: "READY", movingSince: new Date("2026-12-08T10:00:00Z") }),
        volume({ id: "b", containerMountPath: "/b", state: "READY", movingSince: null }),
    ]);
    const [moving, staying] = screen.getAllByRole("listitem");
    expect(within(moving).getByText("Moving")).toBeTruthy();
    expect((within(moving).getByRole("button", { name: "Move /a" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(staying).queryByText("Moving")).toBeNull();
    expect((within(staying).getByRole("button", { name: "Move /b" }) as HTMLButtonElement).disabled).toBe(false);
});

it("says why a moving Volume waits, without the Agent's own words", async () => {
    renderVolumes([
        volume({
            id: "a",
            containerMountPath: "/a",
            state: "READY",
            movingSince: new Date("2026-12-08T10:00:00Z"),
            stateError:
                "Server web-2 is still deleting Volumes to make room for the Volume's copy.\na Volume does not fit",
        }),
    ]);
    fireEvent.focus(screen.getByText("Moving"));
    expect((await screen.findByRole("tooltip")).textContent).toBe(
        "Server web-2 is still deleting Volumes to make room for the Volume's copy.",
    );
});

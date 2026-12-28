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
    input: vi.fn(),
    usage: vi.fn(),
    remove: vi.fn(),
    download: vi.fn(),
}));
vi.mock("@/web/lib/states/zustand.states", async (importOriginal) => ({
    // The dialog host fastploy.yaml's save choice opens in stays real.
    ...(await importOriginal<typeof import("@/web/lib/states/zustand.states")>()),
    useConfirmDialog: (
        selector: (state: { openConfirmDialog: typeof mocks.confirm; openInputDialog: typeof mocks.input }) => unknown,
    ) => selector({ openConfirmDialog: mocks.confirm, openInputDialog: mocks.input }),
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
    api = createTestApi();
    api.answer(
        appContracts.getAppVolumeUsage,
        settingRoute((_body, appId) => mocks.usage(appId)),
    );
    api.answer(appContracts.getDatabaseSpace, null);
    api.answer(appContracts.deleteVolume, async ({ params }) => {
        await mocks.remove(params.volumeId);
        return { appId: "demo-app", detached: false };
    });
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

it("shows the size a Volume grew to, what it may grow to, and its usage", async () => {
    renderList(false, createTestApp({ appVolumes: [volume({ imageSize: 125, maxSize: 1024 })] }));
    expect(await screen.findByText("25 MB used (20%)")).toBeTruthy();
    expect(screen.getByText(/125 MB, grows to 1 GB/)).toBeTruthy();
});

it("splits a database's used space into its data, its engine's logs and the rest", async () => {
    api.answer(appContracts.getDatabaseSpace, { volumeId: "own", dataBytes: 5_242_880, logBytes: 19_922_944 });
    renderList(false, { ...createApp(), appType: "POSTGRES" });
    expect(await screen.findByText("Data 5 MB · database logs 19 MB · other 1 MB")).toBeTruthy();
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

it("deletes an own Volume once its path is typed, and detaches an attached one after confirmation", async () => {
    mocks.input.mockResolvedValueOnce("/dat").mockResolvedValueOnce("/data");
    mocks.confirm.mockResolvedValueOnce(false);
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Delete /data" }));
    await waitFor(() => expect(mocks.input).toHaveBeenCalledTimes(1));
    expect(mocks.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete /data" }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("own"));
    expect(mocks.input).toHaveBeenCalledWith(
        expect.objectContaining({
            title: "Delete /data?",
            okButton: "Delete Volume",
            destructive: true,
            confirmationValue: "/data",
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Detach /shared" }));
    await waitFor(() =>
        expect(mocks.confirm).toHaveBeenLastCalledWith(
            expect.objectContaining({ title: "Detach /shared?", okButton: "Detach Volume" }),
        ),
    );
    expect(mocks.remove).toHaveBeenCalledTimes(1);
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

it("says in plain words why a Volume could not be made, with the Server's own words folded away", async () => {
    renderVolumes([
        volume({
            id: "c",
            containerMountPath: "/c",
            state: "FAILED",
            stateError: "Its Server couldn't make this Volume. Deploy the App to try again.\nlosetup: exit status 1",
        }),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Not created: why" }));
    const why = await screen.findByRole("dialog");
    expect(within(why).getByText("Its Server couldn't make this Volume. Deploy the App to try again.")).toBeTruthy();
    const details = within(why).getByText("Technical details").closest("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("losetup: exit status 1");
});

it("marks a Volume moving to another Server", () => {
    renderVolumes([
        volume({ id: "a", containerMountPath: "/a", state: "READY", movingSince: new Date("2026-12-08T10:00:00Z") }),
        volume({ id: "b", containerMountPath: "/b", state: "READY", movingSince: null }),
    ]);
    const [moving, staying] = screen.getAllByRole("listitem");
    expect(within(moving).getByText("Moving")).toBeTruthy();
    expect(within(staying).queryByText("Moving")).toBeNull();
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

it("says a moving Volume's Apps are stopped where its Server is too full to copy beside them", async () => {
    api.answer(appContracts.getVolumeMoveOptions, {
        volumes: [],
        apps: [],
        serverName: "web-1",
        refusal: null,
        live: false,
        copyBytes: null,
        targets: [],
        move: {
            phase: "FINISHING",
            live: false,
            targetName: "web-2",
            startsAt: null,
            copiedBytes: 0,
            totalBytes: 0,
        },
    });
    renderVolumes([
        volume({ id: "a", containerMountPath: "/a", state: "READY", movingSince: new Date("2026-12-08T10:00:00Z") }),
    ]);
    fireEvent.focus(screen.getByText("Moving"));
    await waitFor(() =>
        expect(screen.getByRole("tooltip").textContent).toBe(
            "Copying to web-2 while its Apps are stopped. They start there right after.",
        ),
    );
});

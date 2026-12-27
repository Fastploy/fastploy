import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { appContracts } from "@/shared/contracts/app";
import DefaultPortEditDialog from "./networking/default-port-edit";
import StorageEditDialog from "./volumes/storage-edit-overlay";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
/** The Volume save's fake route, called with the body it received. */
const saveVolume = vi.fn();

let api = createTestApi();
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppPort, undefined);
    api.answer(appContracts.saveVolume, ({ body }) => {
        saveVolume(body);
        return undefined;
    });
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
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

it("retains UDP when editing an existing private port", async () => {
    render(
        <DefaultPortEditDialog
            appId="app"
            appPort={{
                id: "port",
                appId: "app",
                port: 53,
                protocol: "UDP",
                createdAt: new Date(0),
                updatedAt: new Date(0),
            }}
        >
            <button type="button">Edit port</button>
        </DefaultPortEditDialog>,
        { wrapper: api.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit port" }));
    expect(screen.getByRole("combobox", { name: "Protocol" }).textContent).toBe("UDP");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "5353" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
        expect(api.calls.map(({ contract, params, body }) => [contract, params, body])).toEqual([
            [appContracts.saveAppPort, { appId: "app" }, { port: 5353, protocol: "UDP", id: "port" }],
        ]),
    );
    // A port reaches the Compute with the next deploy, and the toast offers it.
    await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Port saved", {
            description: "Deploy the App to apply it.",
            action: expect.objectContaining({ label: "Deploy now" }),
        }),
    );
});

it("retains a read-only volume mount when editing its size", async () => {
    render(
        <StorageEditDialog
            app={createTestApp()}
            volume={{
                id: "volume",
                appId: "demo-app",
                containerMountPath: "/data",
                size: 1024,
                maxSize: 102_400,
                sharedAccess: false,
                readOnly: true,
                shareWithOtherApps: false,
                sharedVolumeId: null,
                stackVolumeName: null,
                handle: "volume",
                serverId: null,
                state: "PENDING",
                stateError: null,
                imageSize: null,
                movingSince: null,
                createdAt: new Date(0),
                updatedAt: new Date(0),
            }}
        >
            <button type="button">Edit volume</button>
        </StorageEditDialog>,
        { wrapper: settingsWrapper(api) },
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit volume" }));
    expect(screen.getByRole("checkbox", { name: "Mount read-only" }).getAttribute("data-state")).toBe("checked");
    fireEvent.change(screen.getByLabelText("Storage size"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
        expect(saveVolume).toHaveBeenCalledWith(expect.objectContaining({ id: "volume", readOnly: true, size: 2_048 })),
    );
});

it("adds a Volume with the mount path and size it shows, without typing either", async () => {
    // The App mounts a Volume at /data already.
    const app = { ...createTestApp(), appVolumes: [{ containerMountPath: "/data" }] as never };
    render(
        <StorageEditDialog app={app}>
            <button type="button">Add volume</button>
        </StorageEditDialog>,
        { wrapper: settingsWrapper(api) },
    );
    fireEvent.click(screen.getByRole("button", { name: "Add volume" }));
    expect(screen.getByLabelText<HTMLInputElement>("Mount path").value).toBe("/data-2");
    expect(screen.getByLabelText<HTMLInputElement>("Storage size").value).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
        expect(saveVolume).toHaveBeenCalledWith(
            expect.objectContaining({ containerMountPath: "/data-2", size: 2_048, sharedAccess: false }),
        ),
    );
});

it("keeps what the person typed when the App is fetched again while the form is open", () => {
    const volumes = () => [{ containerMountPath: "/data" }] as never;
    const app = { ...createTestApp(), appVolumes: volumes() };
    const { rerender } = render(
        <StorageEditDialog app={app}>
            <button type="button">Add volume</button>
        </StorageEditDialog>,
        { wrapper: settingsWrapper(api) },
    );
    fireEvent.click(screen.getByRole("button", { name: "Add volume" }));
    fireEvent.change(screen.getByLabelText("Mount path"), { target: { value: "/uploads" } });
    fireEvent.change(screen.getByLabelText("Storage size"), { target: { value: "25" } });

    // A refetch brings the same Volumes as new objects.
    rerender(
        <StorageEditDialog app={{ ...app, appVolumes: volumes() }}>
            <button type="button">Add volume</button>
        </StorageEditDialog>,
    );
    expect(screen.getByLabelText<HTMLInputElement>("Mount path").value).toBe("/uploads");
    expect(screen.getByLabelText<HTMLInputElement>("Storage size").value).toBe("25");
});

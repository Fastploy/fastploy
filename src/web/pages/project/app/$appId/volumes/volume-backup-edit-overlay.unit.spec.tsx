import type { AppVolume, BackupPolicy } from "@prisma/client";
import { cleanup, fireEvent, render as renderInDom, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { backupsContracts } from "@/shared/contracts/app/backups";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));
vi.mock("@/web/components/custom/select-form-field", () => ({
    default: ({
        form,
        name,
        label,
        values,
        disabled,
        formDescription,
    }: {
        form: UseFormReturn<FieldValues>;
        name: string;
        label: string;
        values: [string, string][];
        disabled?: boolean;
        formDescription?: ReactNode;
    }) => (
        <div>
            <select
                aria-label={label}
                disabled={disabled}
                value={form.watch(name) ?? ""}
                onChange={(event) => form.setValue(name, event.target.value)}
            >
                {values.map(([value, text]) => (
                    <option key={value} value={value}>
                        {text}
                    </option>
                ))}
            </select>
            {formDescription}
        </div>
    ),
}));

import VolumeBackupEditDialog from "./volume-backup-edit-overlay";

/** The schedule dialog with the API answering a save from `mocks.save`, as in the app with its tooltips. */
function render(ui: React.ReactElement) {
    const api = createTestApi();
    api.answer(backupsContracts.saveBackupPolicy, (received) => mocks.save(received));
    const routing = createTestRouter();
    return renderInDom(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </routing.wrapper>
        ),
    });
}
const openAdvanced = () => fireEvent.click(screen.getByRole("button", { name: "Advanced" }));

const storage = { id: "8d0f1f53-0c4d-4bb4-9a3e-0f5c5b1b8f11", name: "Backups bucket", managed: false };
const volume = { id: "volume-1", containerMountPath: "/data" } as AppVolume;
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const options = (label: string) =>
    Array.from((screen.getByLabelText(label) as HTMLSelectElement).options).map((option) => option.textContent);

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("offers database backup settings for PostgreSQL and every retention for Volume backups", async () => {
    render(
        <VolumeBackupEditDialog
            open
            app={createTestApp({ appType: "POSTGRES", containerImageSource: "postgres:17-alpine" })}
            storageConnections={[storage]}
            volumes={[volume]}
        />,
    );
    expect(screen.getByText("Add backup schedule")).toBeTruthy();
    expect(options("Backup type")).toEqual(["Database", "Continuous PostgreSQL", "Volume"]);
    expect(screen.queryByText("Attempts")).toBeNull();
    openAdvanced();
    expect(screen.getByText("Attempts")).toBeTruthy();
    expect(screen.queryByText("Test restore schedule")).toBeNull();
    expect(screen.queryByLabelText("Volume")).toBeNull();

    choose("Test restore", "SCHEDULED");
    expect(await screen.findByText("Test restore schedule")).toBeTruthy();
    choose("Retention", "GFS");
    expect(await screen.findByText("Yearly backups")).toBeTruthy();
    choose("Backup type", "POSTGRES_PHYSICAL");
    expect(await screen.findByText(/any second it keeps/)).toBeTruthy();

    choose("Backup type", "VOLUME");
    expect(await screen.findByText("Yearly backups")).toBeTruthy();
    expect(screen.queryByText("Attempts")).toBeNull();
    choose("Retention", "COUNT");
    expect(await screen.findByText("Backups to keep")).toBeTruthy();
    expect(options("Volume")).toEqual(["/data"]);
});

it("offers Redis only Volume backups, since Fastploy takes no database Backups of it", () => {
    render(
        <VolumeBackupEditDialog
            open
            app={createTestApp({ appType: "REDIS", containerImageSource: "redis:8" })}
            storageConnections={[storage]}
            volumes={[volume]}
        />,
    );
    expect(options("Backup type")).toEqual(["Volume"]);
    expect((screen.getByLabelText("Backup type") as HTMLSelectElement).value).toBe("VOLUME");
});

it("offers Fastploy Backups for every Backup type, Continuous PostgreSQL too", async () => {
    const fastploy = { id: "fastploy", name: "Fastploy Backups", managed: true };
    render(
        <VolumeBackupEditDialog
            open
            app={createTestApp({ appType: "POSTGRES", containerImageSource: "postgres:17-alpine" })}
            storageConnections={[fastploy, storage]}
            volumes={[volume]}
        />,
    );
    const selected = () => (screen.getByLabelText("Storage Connection") as HTMLSelectElement).value;
    expect(options("Storage Connection")).toEqual(["Fastploy Backups", "Backups bucket"]);
    expect(selected()).toBe("fastploy");

    choose("Backup type", "POSTGRES_PHYSICAL");
    expect(options("Storage Connection")).toEqual(["Fastploy Backups", "Backups bucket"]);
    expect(selected()).toBe("fastploy");
});

it("offers only Volume backups for an App and keeps the storage connection of an existing schedule", async () => {
    const onOpenChange = vi.fn();
    mocks.save.mockResolvedValue({ policyId: "policy-1" });
    const policy = {
        id: "5d3b0a36-7d44-4b0e-b4a0-8f7bb7c6c7a1",
        kind: "VOLUME",
        name: "Nightly volume",
        schedule: "0 2 * * *",
        storageConnectionId: storage.id,
        volumeId: volume.id,
        retentionMode: "TIME",
        retentionDays: 7,
    } as BackupPolicy;
    render(
        <VolumeBackupEditDialog
            open
            onOpenChange={onOpenChange}
            app={createTestApp()}
            backupPolicy={policy}
            storageConnections={[storage]}
            volumes={[volume]}
        />,
    );
    expect(screen.getByText("Edit backup schedule")).toBeTruthy();
    expect(options("Backup type")).toEqual(["Volume"]);
    expect((screen.getByLabelText("Storage Connection") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText("To use another, add a new backup schedule.")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Schedule" }).textContent).toBe("Daily");
    expect((screen.getByLabelText("Time") as HTMLInputElement).value).toBe("02:00");
    openAdvanced();
    expect(await screen.findByText("Days to keep backups")).toBeTruthy();
    // A Volume's Backups are tested every week unless the schedule says otherwise.
    expect((screen.getByLabelText("Test restore") as HTMLSelectElement).value).toBe("SCHEDULED");
    expect(screen.getByText("Test restore schedule")).toBeTruthy();
    expect(screen.queryByText("Attempts")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(mocks.save).toHaveBeenCalledWith(
        expect.objectContaining({
            body: expect.objectContaining({
                kind: "VOLUME",
                retentionMode: "TIME",
                retentionDays: 7,
                volumeId: "volume-1",
                verificationMode: "SCHEDULED",
                verificationSchedule: "30 4 * * 0",
            }),
        }),
    );
});

it("saves a Volume schedule whose Backups are tested only on demand", async () => {
    const onOpenChange = vi.fn();
    mocks.save.mockResolvedValue({ policyId: "policy-1" });
    const policy = {
        id: "5d3b0a36-7d44-4b0e-b4a0-8f7bb7c6c7a1",
        kind: "VOLUME",
        name: "Nightly volume",
        schedule: "0 2 * * *",
        storageConnectionId: storage.id,
        volumeId: volume.id,
        retentionMode: "TIME",
        retentionDays: 7,
        verificationMode: "SCHEDULED",
        verificationSchedule: "0 6 * * 1",
    } as BackupPolicy;
    render(
        <VolumeBackupEditDialog
            open
            onOpenChange={onOpenChange}
            app={createTestApp()}
            backupPolicy={policy}
            storageConnections={[storage]}
            volumes={[volume]}
        />,
    );
    openAdvanced();
    choose("Test restore", "MANUAL");
    expect(screen.queryByText("Test restore schedule")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(mocks.save).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ kind: "VOLUME", verificationMode: "MANUAL" }) }),
    );
});

it("opens from its trigger and shows a failed save", async () => {
    mocks.save.mockResolvedValue(new ApiProblem(400, { detail: "Storage Connection unavailable" }));
    render(
        <VolumeBackupEditDialog app={createTestApp({ appType: "MYSQL" })} storageConnections={[storage]} volumes={[]}>
            <button type="button">Add</button>
        </VolumeBackupEditDialog>,
    );
    expect(screen.queryByText("Add backup schedule")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(options("Backup type")).toEqual(["Database", "Volume"]);
    expect(screen.queryByText(/add a new backup schedule/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Storage Connection unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Add backup schedule")).toBeNull());
});

it("writes a preset schedule as cron and opens one that matches no preset as Custom", async () => {
    mocks.save.mockResolvedValue({ policyId: "policy-1" });
    const policy = {
        id: "5d3b0a36-7d44-4b0e-b4a0-8f7bb7c6c7a1",
        kind: "VOLUME",
        name: "Nightly volume",
        schedule: "0 2 1 * *",
        storageConnectionId: storage.id,
        volumeId: volume.id,
        retentionMode: "COUNT",
        retentionCount: 7,
    } as BackupPolicy;
    render(
        <VolumeBackupEditDialog
            open
            app={createTestApp()}
            backupPolicy={policy}
            storageConnections={[storage]}
            volumes={[volume]}
        />,
    );
    expect(screen.getByRole("combobox", { name: "Schedule" }).textContent).toBe("Custom");
    const cron = screen.getByLabelText("Cron expression") as HTMLInputElement;
    expect(cron.value).toBe("0 2 1 * *");
    fireEvent.change(cron, { target: { value: "30 4 * * *" } });
    expect(await screen.findByText("Every day at 04:30 UTC")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
        expect(mocks.save).toHaveBeenCalledWith(
            expect.objectContaining({ body: expect.objectContaining({ schedule: "30 4 * * *" }) }),
        ),
    );
});

it("links admins to Integrations and asks others to ask an admin for storage", () => {
    const { unmount } = render(
        <VolumeBackupEditDialog open isAdmin app={createTestApp()} storageConnections={[]} volumes={[volume]} />,
    );
    expect(screen.getByRole("link", { name: "Add storage in Integrations" }).getAttribute("href")).toBe(
        "/settings/integrations",
    );
    unmount();

    render(<VolumeBackupEditDialog open app={createTestApp()} storageConnections={[]} volumes={[volume]} />);
    expect(screen.getByText("Ask an admin to add storage.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Integrations/ })).toBeNull();
});

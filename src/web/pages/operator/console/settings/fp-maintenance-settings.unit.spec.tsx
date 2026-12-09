import { cleanup, fireEvent, render as renderDom, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";

const mocks = vi.hoisted(() => ({ reason: vi.fn(), typedName: vi.fn(), toast: vi.fn() }));
vi.mock("../../use-audit-reason", () => ({ useAuditReason: () => mocks.reason }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (selector: (state: { openInputDialog: typeof mocks.typedName }) => unknown) =>
        selector({ openInputDialog: mocks.typedName }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromMutation: async (run: () => Promise<unknown>, success: (result: unknown) => string) => {
            mocks.toast(success(await run()));
        },
    },
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import FastployMaintenanceSettings from "./fp-maintenance-settings";

let api: ReturnType<typeof createTestApi>;
const render = (ui: ReactElement) => renderDom(ui, { wrapper: api.wrapper });
/** The tasks run, each with the Organization it named and the audit reason. */
const ran = () =>
    api.calls
        .filter(({ contract }) => contract === appContracts.runPlatformTask)
        .map(({ params, body }) => ({ task: params.task, ...(body as object) }));

const northwind = { id: "org-1", name: "Northwind" };
const row = (label: string) => screen.getByText(label).closest("[class*='justify-between']") as HTMLElement;
const runButton = (label: string) => within(row(label)).getByRole("button", { name: "Run" }) as HTMLButtonElement;

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.runPlatformTask, { message: "Image storage restarting" });
    mocks.reason.mockResolvedValue("Disk almost full");
    mocks.typedName.mockResolvedValue("Northwind");
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("keeps Organization tasks off until an Organization is chosen, with the picker above them", () => {
    render(<FastployMaintenanceSettings organizationPicker={<p>Picker</p>} />);
    expect(runButton("Clean temporary files").disabled).toBe(false);
    expect(runButton("Delete all stored images").disabled).toBe(true);
    expect(screen.getByText("Picker")).toBeTruthy();
});

it("runs a task with the reason for the audit log, after 2FA", async () => {
    render(<FastployMaintenanceSettings organization={northwind} />);
    expect(runButton("Restart image storage").className).not.toContain("text-danger");

    fireEvent.click(runButton("Restart image storage"));
    await waitFor(() =>
        expect(ran()).toEqual([{ task: "updateRegistry", organizationId: "org-1", reason: "Disk almost full" }]),
    );
    // The toast says what the task did, in the server's words.
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Image storage restarting"));
    expect(mocks.reason).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Restart image storage?", okButton: "Restart image storage" }),
        { action: "updateRegistry", target: "org-1" },
    );
    expect(mocks.typedName).not.toHaveBeenCalled();

    fireEvent.click(runButton("Clean temporary files"));
    await waitFor(() => expect(ran()[1]).toEqual({ task: "cleanupOldTmpFiles", reason: "Disk almost full" }));
});

it("asks for the Organization's name before a destructive task", async () => {
    render(<FastployMaintenanceSettings organization={northwind} />);
    expect(runButton("Delete all stored images").className).toContain("text-danger");

    fireEvent.click(runButton("Delete all stored images"));
    await waitFor(() =>
        expect(ran()).toEqual([{ task: "purgeRegistryImages", organizationId: "org-1", reason: "Disk almost full" }]),
    );
    expect(mocks.typedName).toHaveBeenCalledWith(
        expect.objectContaining({
            title: "Delete all stored images?",
            destructive: true,
            confirmationValue: "Northwind",
        }),
    );
    expect(mocks.reason).toHaveBeenCalledWith(expect.objectContaining({ destructive: true }), {
        action: "purgeRegistryImages",
        target: "org-1",
    });
    expect(mocks.typedName.mock.invocationCallOrder[0]).toBeLessThan(mocks.reason.mock.invocationCallOrder[0]);
});

it.each([
    ["the name is not entered", "Delete all stored images", () => mocks.typedName.mockResolvedValue(undefined)],
    ["the reason or 2FA is cancelled", "Delete all stored images", () => mocks.reason.mockResolvedValue(undefined)],
    ["the reason or 2FA is cancelled", "Clean temporary files", () => mocks.reason.mockResolvedValue(undefined)],
])("runs nothing when %s (%s)", async (_, label, decline) => {
    decline();
    render(<FastployMaintenanceSettings organization={northwind} />);
    fireEvent.click(runButton(label));
    // The buttons wait while a task is pending, so enabled again means the attempt ended.
    await waitFor(() => expect(mocks.reason.mock.calls.length + mocks.typedName.mock.calls.length).toBeGreaterThan(0));
    await waitFor(() => expect(runButton(label).disabled).toBe(false));
    expect(ran()).toEqual([]);
});

import { zodResolver } from "@hookform/resolvers/zod";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { deployToApply, type SavedDescription } from "@/shared/settings/field-behaviour";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { SettingsFormCard } from "./settings-form-card";
import { SettingsFormGroup } from "./settings-form-group";
import { confirmDiscardUnsavedChanges } from "./settings-form-group.utils";

const toast = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const schema = z.object({ name: z.string().min(1, "Enter a name.") });
type Save = (state: unknown, values: { name: string }) => Promise<ServerActionResult<unknown, unknown>>;

function NameCard({
    label,
    save,
    saved = `${label} saved`,
    savedDescription,
}: {
    label: string;
    save: Save;
    saved?: string;
    savedDescription?: SavedDescription;
}) {
    const form = useForm({ resolver: zodResolver(schema), defaultValues: { name: label.toLowerCase() } });
    return (
        <SettingsFormCard title={label} form={form} save={save} saved={saved} savedDescription={savedDescription}>
            <input aria-label={label} {...form.register("name")} aria-invalid={!!form.formState.errors.name} />
            <p>{form.formState.errors.name?.message}</p>
        </SettingsFormCard>
    );
}

const ok = () => vi.fn<Save>().mockResolvedValue({ status: "success" });
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const bar = () => document.querySelector("[data-unsaved-changes]");
const press = (name: string) => act(async () => fireEvent.click(screen.getByRole("button", { name })));

const scrollIntoView = vi.fn();
beforeEach(() => {
    Element.prototype.scrollIntoView = scrollIntoView;
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

function renderGroup(saveSource: Save, saveBuild: Save, onDirtyChange = vi.fn()) {
    render(
        <SettingsFormGroup onDirtyChange={onDirtyChange}>
            <NameCard label="Source" save={saveSource} />
            <NameCard label="Build" save={saveBuild} />
        </SettingsFormGroup>,
    );
    return onDirtyChange;
}

it("shows one bar for the whole group only while something changed, and discards every card", () => {
    const onDirtyChange = renderGroup(ok(), ok());
    expect(bar()).toBeNull();
    type("Source", "web");
    expect(screen.getByRole("status").textContent).toBe("1 unsaved change");
    type("Build", "docker");
    expect(screen.getByRole("status").textContent).toBe("2 unsaved changes");
    expect(onDirtyChange).toHaveBeenLastCalledWith(2);
    // The cards have no Save of their own.
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(bar()).toBeNull();
    expect((screen.getByLabelText("Source") as HTMLInputElement).value).toBe("source");
    expect((screen.getByLabelText("Build") as HTMLInputElement).value).toBe("build");
    expect(onDirtyChange).toHaveBeenLastCalledWith(0);
});

it("saves every changed card with one toast, and only the changed ones", async () => {
    const [saveSource, saveBuild] = [ok(), ok()];
    renderGroup(saveSource, saveBuild);
    type("Source", "web");
    await press("Save");
    expect(saveSource).toHaveBeenCalledWith(expect.anything(), { name: "web" });
    expect(saveBuild).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Source saved", { description: undefined, action: undefined });
    expect(bar()).toBeNull();

    type("Source", "api");
    type("Build", "docker");
    toast.success.mockClear();
    expect(screen.getByRole("status").textContent).toBe("2 unsaved changes");
    await press("Save");
    expect(saveSource).toHaveBeenLastCalledWith(expect.anything(), { name: "api" });
    expect(saveBuild).toHaveBeenCalledWith(expect.anything(), { name: "docker" });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Changes saved", { description: undefined, action: undefined });
});

it.each([
    { waiting: ["Source"], description: "Deploy the App to apply the change." },
    { waiting: ["Source", "Build"], description: "Deploy the App to apply the changes." },
])("counts only the changes that wait for a deploy in one toast: $waiting", async ({ waiting, description }) => {
    const labels = ["Source", "Build", "Traffic"];
    render(
        <SettingsFormGroup>
            {labels.map((label) => (
                <NameCard
                    key={label}
                    label={label}
                    save={ok()}
                    savedDescription={waiting.includes(label) ? deployToApply : "Applied."}
                />
            ))}
        </SettingsFormGroup>,
    );
    for (const label of labels) type(label, `${label}-edited`);
    await press("Save");
    expect(toast.success).toHaveBeenCalledWith("Changes saved", { description, action: undefined });
});

it("keeps a refused card's changes with its error in view, while the others save", async () => {
    const saveSource = vi.fn<Save>().mockResolvedValue({ status: "error", message: "That name is taken." });
    const saveBuild = ok();
    renderGroup(saveSource, saveBuild);
    type("Source", "web");
    type("Build", "docker");
    await press("Save");
    expect(saveBuild).toHaveBeenCalled();
    expect(screen.getByText("That name is taken.")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("1 unsaved change");
    expect(toast.success).toHaveBeenCalledWith("Build saved", expect.anything());
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("That name is taken.")).toBeNull();
});

it("checks each field before saving and saves nothing that fails", async () => {
    const saveSource = ok();
    renderGroup(saveSource, ok());
    type("Source", "");
    await press("Save");
    expect(saveSource).not.toHaveBeenCalled();
    expect(screen.getByText("Enter a name.")).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalled();
});

it("saves the group when Enter submits a card", async () => {
    const saveSource = ok();
    renderGroup(saveSource, ok());
    type("Source", "web");
    await act(async () => fireEvent.submit(screen.getByLabelText("Source").closest("form") as HTMLFormElement));
    expect(saveSource).toHaveBeenCalledWith(expect.anything(), { name: "web" });
});

it("asks before leaving only while changes are unsaved", async () => {
    const openConfirmDialog = vi.fn().mockResolvedValue(false);
    useConfirmDialog.setState({ openConfirmDialog });
    renderGroup(ok(), ok());
    expect(await confirmDiscardUnsavedChanges()).toBe(true);
    expect(openConfirmDialog).not.toHaveBeenCalled();

    type("Source", "web");
    expect(await confirmDiscardUnsavedChanges()).toBe(false);
    expect(openConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard unsaved changes?" }));
});

it("warns before the page unloads while changes are unsaved", () => {
    renderGroup(ok(), ok());
    const quiet = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(quiet);
    expect(quiet.defaultPrevented).toBe(false);
    type("Source", "web");
    const warned = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(warned);
    expect(warned.defaultPrevented).toBe(true);
});

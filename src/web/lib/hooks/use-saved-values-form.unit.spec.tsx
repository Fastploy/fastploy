import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { SettingsFormCard } from "@/web/components/custom/settings-form-card";
import { SettingsFormGroup } from "@/web/components/custom/settings-form-group";
import { useSavedValuesForm } from "./use-saved-values-form";

type Values = { name: string; replicas: number };

const renderForm = (saved: Values) =>
    renderHook(({ values }) => useSavedValuesForm<Values>(values), { initialProps: { values: saved } });

describe("useSavedValuesForm", () => {
    it("starts from the saved values", () => {
        const { result } = renderForm({ name: "web", replicas: 1 });

        expect(result.current.getValues()).toEqual({ name: "web", replicas: 1 });
        expect(result.current.formState.isDirty).toBe(false);
    });

    it("follows the saved values when they change, such as after a staged change is discarded", () => {
        const { result, rerender } = renderForm({ name: "web", replicas: 2 });

        rerender({ values: { name: "web", replicas: 1 } });

        expect(result.current.getValues("replicas")).toBe(1);
        expect(result.current.formState.isDirty).toBe(false);
    });

    it("keeps a field the person is editing when other saved values change", () => {
        const { result, rerender } = renderForm({ name: "web", replicas: 1 });
        // Reading isDirty subscribes to it, as the Save bar does.
        expect(result.current.formState.isDirty).toBe(false);
        act(() => result.current.setValue("name", "website", { shouldDirty: true }));
        expect(result.current.formState.isDirty).toBe(true);

        rerender({ values: { name: "web", replicas: 3 } });

        expect(result.current.getValues()).toEqual({ name: "website", replicas: 3 });
        expect(result.current.formState.isDirty).toBe(true);
        expect(result.current.formState.dirtyFields).toEqual({ name: true });
    });

    it("counts an edit that now matches the saved value as saved", () => {
        const { result, rerender } = renderForm({ name: "web", replicas: 1 });
        expect(result.current.formState.isDirty).toBe(false);
        act(() => result.current.setValue("name", "website", { shouldDirty: true }));

        rerender({ values: { name: "website", replicas: 1 } });

        expect(result.current.formState.isDirty).toBe(false);
        expect(result.current.formState.dirtyFields).toEqual({});
    });

    it("discards an edit back to the saved values", () => {
        const { result } = renderForm({ name: "web", replicas: 1 });
        act(() => result.current.setValue("name", "website", { shouldDirty: true }));

        act(() => result.current.reset());

        expect(result.current.getValues()).toEqual({ name: "web", replicas: 1 });
        expect(result.current.formState.isDirty).toBe(false);
    });
});

function NameCard({ saved }: { saved: Values }) {
    const form = useSavedValuesForm<Values>(saved);
    return (
        <SettingsFormCard title="App" form={form} save={async () => ({ status: "success" })} saved="Saved">
            <InputFormField control={form.control} name="name" label="Name" />
        </SettingsFormCard>
    );
}

describe("a settings card on useSavedValuesForm", () => {
    afterEach(cleanup);

    it("keeps its Save bar for an edit kept through a change of other saved values", async () => {
        const { rerender } = render(<NameCard saved={{ name: "web", replicas: 1 }} />);
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "website" } });
        expect(await screen.findByRole("button", { name: "Save changes" })).toBeTruthy();

        rerender(<NameCard saved={{ name: "web", replicas: 3 }} />);

        expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("website");
        expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    });
});

type Settings = { name: string; note: string; region: string };

type SaveSettings = () => Promise<{ status: "success" }>;

function SettingsCard({ values, save }: { values: Settings; save: SaveSettings }) {
    const form = useSavedValuesForm<Settings>(values);
    return (
        <SettingsFormCard title="App" form={form} save={save} saved="Saved">
            <InputFormField control={form.control} name="name" label="Name" />
            <InputFormField control={form.control} name="note" label="Note" />
            <InputFormField control={form.control} name="region" label="Region" />
        </SettingsFormCard>
    );
}

/** A card in a settings group, whose bar counts unsaved fields, with a save that ends when the test lets it. */
function renderSavingCard(saved: Settings) {
    let finishSave: (result: { status: "success" }) => void = () => undefined;
    const save = vi.fn<SaveSettings>(() => new Promise((resolve) => (finishSave = resolve)));
    const card = (values: Settings) => (
        <SettingsFormGroup>
            <SettingsCard values={values} save={save} />
        </SettingsFormGroup>
    );
    const { rerender } = render(card(saved));
    return {
        save,
        finishSave: () => act(async () => finishSave({ status: "success" })),
        refresh: (values: Settings) => rerender(card(values)),
    };
}

const fields = () =>
    ["Name", "Note", "Region"].map((label) => (screen.getByLabelText(label) as HTMLInputElement).value);
const unsaved = () => screen.queryByRole("status")?.textContent ?? "nothing unsaved";

/**
 * The name is saved; while the save runs, the note is edited and the region is saved from elsewhere. Whether or not a
 * refresh brings the save back, nothing is lost, only the note counts as unsaved, and Discard returns every field to
 * what is saved.
 */
describe("a save while the person edits and saved values change elsewhere", () => {
    afterEach(cleanup);

    async function saveWhileThingsChange() {
        const card = renderSavingCard({ name: "web", note: "", region: "eu" });
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "website" } });
        fireEvent.click(await screen.findByRole("button", { name: "Save" }));
        await vi.waitFor(() => expect(card.save).toHaveBeenCalledOnce());
        fireEvent.change(screen.getByLabelText("Note"), { target: { value: "draft" } });
        card.refresh({ name: "web", note: "", region: "us" });
        await card.finishSave();
        return card;
    }

    it("when the refresh after it brings the save", async () => {
        const card = await saveWhileThingsChange();
        card.refresh({ name: "website", note: "", region: "us" });

        expect(fields()).toEqual(["website", "draft", "us"]);
        expect(unsaved()).toBe("1 unsaved change");
        fireEvent.click(screen.getByRole("button", { name: "Discard" }));
        expect(fields()).toEqual(["website", "", "us"]);
        expect(unsaved()).toBe("nothing unsaved");
    });

    it("when no refresh comes after it", async () => {
        await saveWhileThingsChange();

        expect(fields()).toEqual(["website", "draft", "us"]);
        expect(unsaved()).toBe("1 unsaved change");
        fireEvent.click(screen.getByRole("button", { name: "Discard" }));
        expect(fields()).toEqual(["website", "", "us"]);
        expect(unsaved()).toBe("nothing unsaved");
    });
});

describe("Discard", () => {
    afterEach(cleanup);

    it("returns every field to the saved values, an edit kept through a refresh included", async () => {
        const card = renderSavingCard({ name: "web", note: "", region: "eu" });
        fireEvent.change(screen.getByLabelText("Note"), { target: { value: "draft" } });
        card.refresh({ name: "web", note: "", region: "us" });
        expect(fields()).toEqual(["web", "draft", "us"]);

        fireEvent.click(await screen.findByRole("button", { name: "Discard" }));

        expect(fields()).toEqual(["web", "", "us"]);
        expect(unsaved()).toBe("nothing unsaved");
    });
});

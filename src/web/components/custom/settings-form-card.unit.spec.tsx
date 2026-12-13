import { zodResolver } from "@hookform/resolvers/zod";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { deployToApply } from "@/shared/settings/field-behaviour";
import { SettingsFormCard } from "./settings-form-card";
import { SettingsFormGroup } from "./settings-form-group";

const toast = vi.hoisted(() => ({ success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const schema = z.object({ name: z.string().min(1), tags: z.array(z.string()) });
type Values = z.infer<typeof schema>;
type Result = ServerActionResult<unknown, Values>;

/** A card whose save the test answers by hand; the server stores what `stored` returns for what it was sent. */
function ProfileCard({
    save,
    changeCount,
}: {
    save: (state: unknown, values: Values) => Promise<Result>;
    changeCount?: (values: Values) => number;
}) {
    const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { name: "api", tags: ["a", "b"] } });
    return (
        <SettingsFormCard<Values, Values, Values>
            title="Profile"
            form={form}
            save={save}
            afterSave={(values, stored) => stored ?? values}
            changeCount={changeCount}
            saved="Profile saved"
            savedDescription={deployToApply}
        >
            <input aria-label="Name" {...form.register("name")} />
            <input aria-label="First tag" {...form.register("tags.0")} />
            <input aria-label="Second tag" {...form.register("tags.1")} />
        </SettingsFormCard>
    );
}

/** A save that waits until the test answers it, so the test can type while it runs. */
function pendingSave() {
    let answer: (result: Result) => void = () => {};
    const save = vi.fn((_state: unknown, _values: Values) => new Promise<Result>((resolve) => (answer = resolve)));
    return { save, answer: (result: Result) => act(async () => answer(result)) };
}

const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
const type = (label: string, text: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value: text } });
const stored = (values: Values): Result => ({ status: "success", data: values }) as Result;

beforeEach(() => {
    // The group scrolls to a failed card's error.
    Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

// The card's footer, or the group's bar, offers Discard only while something is unsaved.
const unsaved = () => screen.queryByRole("button", { name: "Discard" }) !== null;

const layouts: { name: string; wrap: (card: ReactNode) => ReactNode; saveButton: string }[] = [
    { name: "on its own", wrap: (card) => card, saveButton: "Save changes" },
    { name: "in a settings group", wrap: (card) => <SettingsFormGroup>{card}</SettingsFormGroup>, saveButton: "Save" },
];

describe.each(layouts)("SettingsFormCard $name", ({ wrap, saveButton }) => {
    async function startSave(save: (state: unknown, values: Values) => Promise<Result>) {
        render(wrap(<ProfileCard save={save} />));
        type("Name", "web");
        fireEvent.click(screen.getByRole("button", { name: saveButton }));
        await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    }

    it("keeps an edit made while the save ran as an unsaved change, and saves it next time", async () => {
        const { save, answer } = pendingSave();
        await startSave(save);
        expect(save.mock.calls[0][1]).toEqual({ name: "web", tags: ["a", "b"] });

        type("Name", "webshop");
        type("Second tag", "c");
        await answer(stored({ name: "web", tags: ["a", "b"] }));
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Profile saved", expect.anything()));
        expect(value("Name")).toBe("webshop");
        expect(value("Second tag")).toBe("c");
        expect(unsaved()).toBe(true);

        fireEvent.click(screen.getByRole("button", { name: saveButton }));
        await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
        expect(save.mock.calls[1][1]).toEqual({ name: "webshop", tags: ["a", "c"] });
        // React holds every later transition until a pending action ends, so the save must answer.
        await answer(stored({ name: "webshop", tags: ["a", "c"] }));
        expect(unsaved()).toBe(false);
    });

    it("keeps an edit made while the save ran unsaved when the save answers with no stored values", async () => {
        const { save, answer } = pendingSave();
        await startSave(save);
        type("Name", "webshop");
        // The form then continues from what it sent, not from what it holds now.
        await answer({ status: "success" } as Result);
        await waitFor(() => expect(toast.success).toHaveBeenCalled());
        expect(value("Name")).toBe("webshop");
        expect(unsaved()).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "Discard" }));
        expect(value("Name")).toBe("web");
    });

    it("shows the value the server stored for a field left alone while it saved", async () => {
        const { save, answer } = pendingSave();
        await startSave(save);
        type("First tag", "x");
        await answer(stored({ name: "Web", tags: ["a", "b"] }));
        await waitFor(() => expect(toast.success).toHaveBeenCalled());
        expect(value("Name")).toBe("Web");
        expect(value("First tag")).toBe("x");
        expect(unsaved()).toBe(true);

        // Undoing the edit leaves only what is stored, so nothing is unsaved.
        type("First tag", "a");
        expect(unsaved()).toBe(false);
    });

    it("ends with nothing unsaved when nothing changed while it saved", async () => {
        const { save, answer } = pendingSave();
        await startSave(save);
        await answer(stored({ name: "Web", tags: ["a", "b"] }));
        await waitFor(() => expect(toast.success).toHaveBeenCalled());
        expect(value("Name")).toBe("Web");
        expect(unsaved()).toBe(false);
    });

    it.each([
        { edits: ["Name"], description: "Deploy the App to apply the change." },
        { edits: ["Name", "First tag"], description: "Deploy the App to apply the changes." },
    ])("words the saved toast for $edits.length changed fields", async ({ edits, description }) => {
        render(wrap(<ProfileCard save={vi.fn().mockResolvedValue(stored({ name: "web", tags: ["x", "b"] }))} />));
        for (const label of edits) type(label, label === "Name" ? "web" : "x");
        fireEvent.click(screen.getByRole("button", { name: saveButton }));
        await waitFor(() =>
            expect(toast.success).toHaveBeenCalledWith("Profile saved", expect.objectContaining({ description })),
        );
    });

    it("words the saved toast by the card's own count of changes, taken before the save resets the form", async () => {
        const changeCount = vi.fn(
            (values: Values) => values.tags.filter((tag, index) => tag !== ["a", "b"][index]).length,
        );
        render(
            wrap(
                <ProfileCard
                    save={vi.fn().mockResolvedValue(stored({ name: "api", tags: ["x", "y"] }))}
                    changeCount={changeCount}
                />,
            ),
        );
        type("First tag", "x");
        type("Second tag", "y");
        fireEvent.click(screen.getByRole("button", { name: saveButton }));
        await waitFor(() =>
            expect(toast.success).toHaveBeenCalledWith(
                "Profile saved",
                expect.objectContaining({ description: "Deploy the App to apply the changes." }),
            ),
        );
        expect(changeCount).toHaveBeenCalledWith({ name: "api", tags: ["x", "y"] });
    });

    it("keeps every edit, sent or not, when the save fails", async () => {
        const { save, answer } = pendingSave();
        await startSave(save);
        type("Second tag", "c");
        await answer({ status: "error", message: "The server refused." } as Result);
        await waitFor(() => expect(screen.getByText("The server refused.")).toBeTruthy());
        expect(toast.success).not.toHaveBeenCalled();
        expect(value("Name")).toBe("web");
        expect(value("Second tag")).toBe("c");
        expect(unsaved()).toBe(true);
    });
});

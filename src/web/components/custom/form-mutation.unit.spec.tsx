const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { ApiProblem } from "@/shared/api/problem";
import type { FormMutation } from "@/web/lib/api/use-api-form";
import { ActionForm } from "./action-form";
import { ActionFormDialog } from "./action-form-dialog";
import { InputFormField } from "./input-form-field";
import { SettingsFormCard } from "./settings-form-card";

type Values = { name: string };
const taken = new ApiProblem(422, {
    detail: "Check the highlighted fields.",
    errors: { name: ["That name is taken."] },
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

function NameCard({ mutation }: { mutation: FormMutation<Values, Values> }) {
    const form = useForm<Values>({ defaultValues: { name: "Acme" } });
    return (
        <SettingsFormCard<Values, Values, Values>
            title="Organization"
            form={form}
            mutation={mutation}
            saved="Name saved"
        >
            <InputFormField control={form.control} name="name" label="Name" />
        </SettingsFormCard>
    );
}

function NameForm({ mutation, inDialog = false }: { mutation: FormMutation<Values>; inDialog?: boolean }) {
    const form = useForm<Values>({ defaultValues: { name: "" } });
    const fields = (
        <>
            <InputFormField control={form.control} name="name" label="Name" />
            <button type="submit">Create</button>
        </>
    );
    return inDialog ? (
        <ActionFormDialog open onOpenChange={() => undefined} title="New Project" form={form} mutation={mutation}>
            {fields}
        </ActionFormDialog>
    ) : (
        <ActionForm form={form} mutation={mutation} aria-label="Name form">
            {fields}
        </ActionForm>
    );
}

const typeName = (name: string) => fireEvent.change(screen.getByLabelText("Name"), { target: { value: name } });

describe("SettingsFormCard with a mutation", () => {
    it("saves through it, and shows a 422's message under its field", async () => {
        const mutation = {
            mutateAsync: vi
                .fn()
                .mockRejectedValueOnce(taken)
                .mockImplementation(async (v: Values) => v),
        };
        render(<NameCard mutation={mutation} />);
        typeName("Initech");
        fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(screen.getByText("That name is taken.")).toBeTruthy());
        expect(mutation.mutateAsync).toHaveBeenCalledWith({ name: "Initech" });

        fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Name saved", expect.anything()));
        expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    });
});

describe.each([false, true])("ActionForm with a mutation (in a dialog: %s)", (inDialog) => {
    it("sends the values, puts a 422 on the field, and shows any other problem as a toast", async () => {
        const mutation = {
            mutateAsync: vi
                .fn()
                .mockRejectedValueOnce(taken)
                .mockRejectedValueOnce(new ApiProblem(409, { detail: "A Project with that name exists." })),
        };
        render(<NameForm mutation={mutation} inDialog={inDialog} />);
        typeName("Shop");
        fireEvent.click(screen.getByRole("button", { name: "Create" }));
        await waitFor(() => expect(screen.getByText("That name is taken.")).toBeTruthy());
        expect(toast.error).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Create" }));
        await waitFor(() =>
            expect(toast.error).toHaveBeenCalledWith("A Project with that name exists.", { description: undefined }),
        );
        expect(mutation.mutateAsync).toHaveBeenLastCalledWith({ name: "Shop" });
    });
});

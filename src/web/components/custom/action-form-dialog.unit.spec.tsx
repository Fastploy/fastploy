import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { DialogBody } from "@/web/components/ui/dialog";
import { ActionFormDialog } from "./action-form-dialog";
import { DialogFormFooter } from "./dialog-form-footer";
import { InputFormField } from "./input-form-field";

function EditDialog({ saved }: { saved: (value: { name: string }) => void }) {
    const [open, setOpen] = useState(false);
    const form = useForm({ defaultValues: { name: "existing" } });
    return (
        <ActionFormDialog
            open={open}
            onOpenChange={setOpen}
            trigger={<button type="button">Edit</button>}
            title="Edit name"
            description="Choose a name."
            form={form}
            action={saved}
            className="contents"
            size="sm"
        >
            <DialogBody>
                <InputFormField control={form.control} name="name" label="Name" />
            </DialogBody>
            <DialogFormFooter onCancel={() => setOpen(false)} />
        </ActionFormDialog>
    );
}

describe("ActionFormDialog", () => {
    afterEach(cleanup);
    it("forwards the trigger click, renders accessible content, submits values and closes on cancel", async () => {
        const saved = vi.fn();
        render(<EditDialog saved={saved} />);
        expect(screen.queryByRole("dialog")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Edit" }));
        expect(screen.getByRole("dialog", { name: "Edit name" })).toBeTruthy();
        fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "changed" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => expect(saved).toHaveBeenCalledWith({ name: "changed" }));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
});

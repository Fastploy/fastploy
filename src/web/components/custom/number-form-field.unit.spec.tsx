import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { Form } from "@/web/components/ui/form";
import { Actions } from "@/web/lib/utils/actions.utils";
import { NumberFormField } from "./number-form-field";

function RetentionForm({ disabled = false }: { disabled?: boolean }) {
    const form = useForm<{ count?: number }>({ defaultValues: { count: undefined } });
    return (
        <Form {...form}>
            <form onSubmit={Actions.handler(form.handleSubmit(() => {}))}>
                <NumberFormField
                    control={form.control}
                    name="count"
                    label="Keep backups"
                    min={1}
                    disabled={disabled}
                    rules={{ required: "Enter a count" }}
                />
                <button type="submit">Save</button>
                <button type="button" onClick={() => form.setFocus("count")}>
                    Focus count
                </button>
            </form>
        </Form>
    );
}

describe("NumberFormField", () => {
    afterEach(cleanup);
    it("retains the field name and ref for submission and validation focus", async () => {
        render(<RetentionForm />);
        const input = screen.getByRole("spinbutton", { name: "Keep backups" });
        expect(input.getAttribute("name")).toBe("count");
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await screen.findByText("Enter a count");
        await waitFor(() => expect(document.activeElement).toBe(input));
        fireEvent.change(input, { target: { value: "14" } });
        expect(input).toHaveProperty("value", "14");
        fireEvent.change(input, { target: { value: "" } });
        expect(input).toHaveProperty("value", "");
    });
    it("forwards the controller's disabled state", () => {
        render(<RetentionForm disabled />);
        expect(screen.getByRole("spinbutton", { name: "Keep backups" }).hasAttribute("disabled")).toBe(true);
    });
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { Form } from "@/web/components/ui/form";
import { Actions } from "@/web/lib/utils/actions.utils";
import SelectFormField from "./select-form-field";

function PortForm({
    disabled = false,
    initial = 3000,
    next = 8080,
    onSubmit = () => {},
}: {
    disabled?: boolean;
    initial?: string | number;
    next?: string | number;
    onSubmit?: (values: { port: string | number }) => void;
}) {
    const form = useForm({ defaultValues: { port: initial } });
    return (
        <Form {...form}>
            <form
                aria-label="Port settings"
                onSubmit={Actions.handler(form.handleSubmit((values) => onSubmit(values)))}
            >
                <SelectFormField
                    form={form}
                    name="port"
                    label="Port"
                    disabled={disabled}
                    values={[
                        ["3000", "App port"],
                        ["8080", "Reset port"],
                    ]}
                />
                <button type="button" onClick={() => form.reset({ port: next })}>
                    Reset
                </button>
                <button type="submit">Save</button>
            </form>
        </Form>
    );
}

describe("SelectFormField", () => {
    afterEach(cleanup);

    it.each([
        { initial: 3000, next: 8080 },
        { initial: "3000", next: "8080" },
    ])("displays $initial and follows form.reset to $next without remounting", ({ initial, next }) => {
        render(<PortForm initial={initial} next={next} />);
        const select = screen.getByRole("combobox");
        expect(select.textContent).toBe("App port");
        fireEvent.click(screen.getByRole("button", { name: "Reset" }));
        expect(screen.getByRole("combobox")).toBe(select);
        expect(select.textContent).toBe("Reset port");
    });

    it("disables only the Select interaction while retaining React Hook Form values", async () => {
        const submitted = vi.fn();
        render(<PortForm disabled onSubmit={submitted} />);
        expect(screen.getByRole("combobox").hasAttribute("disabled")).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "Reset" }));
        fireEvent.submit(screen.getByRole("form", { name: "Port settings" }));
        await waitFor(() => expect(submitted).toHaveBeenCalledWith({ port: 8080 }));
    });
});

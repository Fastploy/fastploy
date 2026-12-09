import { zodResolver } from "@hookform/resolvers/zod";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useActionState } from "react";
import { useForm } from "react-hook-form";
import * as z from "zod";
import { ActionForm } from "./action-form";
import { InputFormField } from "./input-form-field";
import { SubmitButton } from "./submit-button";
import { SwitchFormField } from "./switch-form-field";

const schema = z.object({ port: z.string().min(1, "Port is required").transform(Number) });

function PortForm({ saved }: { saved: (port: number) => void }) {
    const form = useForm<z.input<typeof schema>, unknown, z.output<typeof schema>>({
        resolver: zodResolver(schema),
        defaultValues: { port: "" },
    });
    const [state, action] = useActionState(async (_previous: number, values: z.output<typeof schema>) => {
        saved(values.port);
        return values.port;
    }, 0);
    return (
        <ActionForm form={form} action={action} aria-label="Port settings">
            <InputFormField control={form.control} name="port" label="Port" description="Container port" />
            <button type="submit">Save</button>
            <button type="button" onClick={() => form.reset({ port: "8080" })}>
                Reset
            </button>
            <output>{state}</output>
        </ActionForm>
    );
}

describe("ActionForm with InputFormField", () => {
    afterEach(cleanup);

    it("associates labels and errors, validates input, and dispatches transformed values", async () => {
        const saved = vi.fn();
        render(<PortForm saved={saved} />);
        const input = screen.getByRole("textbox", { name: "Port" });
        expect(input.getAttribute("aria-describedby")).toBeTruthy();
        fireEvent.submit(screen.getByRole("form", { name: "Port settings" }));
        await screen.findByText("Port is required");
        expect(input.getAttribute("aria-invalid")).toBe("true");
        expect(saved).not.toHaveBeenCalled();
        fireEvent.change(input, { target: { value: "3000" } });
        fireEvent.submit(screen.getByRole("form", { name: "Port settings" }));
        await waitFor(() => expect(saved).toHaveBeenCalledWith(3000));
        await waitFor(() => expect(screen.getByRole("status").textContent).toBe("3000"));
        fireEvent.click(screen.getByRole("button", { name: "Reset" }));
        expect(screen.getByRole("textbox", { name: "Port" })).toBe(input);
        expect(input).toHaveProperty("value", "8080");
    });
});

function PendingForm({ finish }: { finish: Promise<void> }) {
    const form = useForm({ defaultValues: { name: "test" } });
    const [state, action] = useActionState(async () => {
        await finish;
        return "Saved";
    }, "Ready");
    return (
        <ActionForm form={form} action={action} aria-label="Pending form">
            <SubmitButton>Save changes</SubmitButton>
            <output>{state}</output>
        </ActionForm>
    );
}

it("keeps the submit button pending until the asynchronous action completes", async () => {
    const pending = Promise.withResolvers<void>();
    render(<PendingForm finish={pending.promise} />);
    fireEvent.submit(screen.getByRole("form", { name: "Pending form" }));
    await waitFor(() => expect(screen.getByRole("button")).toHaveProperty("disabled", true));
    await act(async () => {
        await Promise.resolve();
    });
    expect(screen.getByRole("button")).toHaveProperty("disabled", true);
    await act(async () => pending.resolve());
    await screen.findByText("Saved");
    expect(screen.getByRole("button", { name: "Save changes" })).toHaveProperty("disabled", false);
    cleanup();
});

function SwitchForm() {
    const form = useForm({ defaultValues: { enabled: false } });
    const [state, action] = useActionState(async () => "Saved", "Ready");
    return (
        <ActionForm form={form} action={action} aria-label="Switch form">
            <SwitchFormField control={form.control} name="enabled" label="Enabled" />
            <SubmitButton>Save changes</SubmitButton>
            <output>{state}</output>
        </ActionForm>
    );
}

it("keeps a switch where the user put it after the action completes", async () => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    render(<SwitchForm />);
    fireEvent.click(screen.getByRole("switch", { name: "Enabled" }));
    fireEvent.submit(screen.getByRole("form", { name: "Switch form" }));
    await screen.findByText("Saved");
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toHaveProperty("disabled", false));
    expect(screen.getByRole("switch", { name: "Enabled" }).getAttribute("aria-checked")).toBe("true");
    cleanup();
    vi.unstubAllGlobals();
});

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { InputDialog } from "./input-dialog";

afterEach(cleanup);

it("asks for the exact name to delete, offers it to copy, and resolves only once it matches", async () => {
    render(
        <TooltipProvider>
            <InputDialog />
        </TooltipProvider>,
    );
    let result: Promise<string | undefined> = Promise.resolve(undefined);
    act(() => {
        result = useInputDialog.getState().openInputDialog({
            title: "Delete web?",
            description: "This deletes the App and its data.",
            okButton: "Delete App",
            confirmationValue: "web",
            fieldName: "ignored",
        });
    });
    expect(screen.getByLabelText("Enter web to confirm")).toBeTruthy();
    expect(screen.queryByText("ignored")).toBeNull();
    expect(screen.getByRole("button", { name: /web/ })).toBeTruthy();
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "we" } });
    expect(screen.getByRole("button", { name: "Delete App" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/exactly\./)).toBeTruthy();
    fireEvent.change(field, { target: { value: "web" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete App" }));
    expect(await result).toBe("web");
});

it("labels a plain input with its field name", () => {
    render(<InputDialog />);
    act(() => {
        void useInputDialog
            .getState()
            .openInputDialog({ title: "Rename", description: "Give the App a new name.", fieldName: "Name" });
    });
    expect(screen.getByLabelText("Name")).toBeTruthy();
    act(() => {
        useInputDialog.getState().closeDialog();
    });
});

it("marks one-time codes correctly and clears sensitive dialog state on submit", async () => {
    render(<InputDialog />);
    let result: Promise<string | undefined> = Promise.resolve(undefined);
    act(() => {
        result = useInputDialog.getState().openInputDialog({
            title: "Confirm it's you",
            description: "Enter the current authenticator code.",
            fieldName: "Code",
            inputType: "password",
            autoComplete: "one-time-code",
            inputMode: "numeric",
            maxLength: 6,
            pattern: "[0-9]{6}",
            placeholder: "123456",
            okButton: "Verify and continue",
        });
    });

    const input = screen.getByLabelText("Code");
    expect(input.getAttribute("autocomplete")).toBe("one-time-code");
    expect(input.getAttribute("inputmode")).toBe("numeric");
    expect(input.getAttribute("maxlength")).toBe("6");
    expect(input.getAttribute("pattern")).toBe("[0-9]{6}");

    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify and continue" }));

    expect(await result).toBe("123456");
    expect(useInputDialog.getState().data).toBeNull();
    expect(screen.queryByPlaceholderText("123456")).toBeNull();
});

it("rejects saved-password-shaped values", () => {
    render(<InputDialog />);
    act(() => {
        void useInputDialog.getState().openInputDialog({
            title: "Confirm it's you",
            description: "Enter the current authenticator code.",
            maxLength: 6,
            pattern: "[0-9]{6}",
            placeholder: "123456",
            okButton: "Verify and continue",
        });
    });

    fireEvent.change(screen.getByPlaceholderText("123456"), { target: { value: "not-a-one-time-code" } });
    expect(screen.getByRole("button", { name: "Verify and continue" }).hasAttribute("disabled")).toBe(true);
    act(() => useInputDialog.getState().closeDialog());
});

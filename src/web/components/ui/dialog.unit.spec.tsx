import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "./dialog";

function Form({ update }: { update: string }) {
    return (
        <div data-testid="workspace">
            <button type="button">Background action</button>
            <Dialog>
                <DialogTrigger>Open settings</DialogTrigger>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Settings</DialogTitle>
                        <DialogDescription>{update}</DialogDescription>
                    </DialogHeader>
                    <DialogBody>
                        <label>
                            Name
                            <input aria-label="Name" />
                        </label>
                    </DialogBody>
                </DialogContent>
            </Dialog>
        </div>
    );
}

afterEach(cleanup);

it("keeps the portalled modal and input intact during background updates, then restores focus on Escape", async () => {
    const view = render(<Form update="Initial status" />);
    const trigger = screen.getByRole("button", { name: "Open settings" });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog");
    expect(screen.getByTestId("workspace").contains(dialog)).toBe(false);
    expect(screen.queryByRole("button", { name: "Background action" })).toBeNull();
    const input = screen.getByRole("textbox", { name: "Name" });
    input.focus();
    fireEvent.change(input, { target: { value: "My App" } });
    view.rerender(<Form update="Build failed" />);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(document.activeElement).toBe(input);
    expect((input as HTMLInputElement).value).toBe("My App");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
});

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useDialogContext } from "@/web/lib/states/dialog-context";
import { useDialog } from "@/web/lib/states/zustand.states";
import { GenericDialog } from "./generic-dialog";

function Content() {
    const { closeDialog } = useDialogContext();
    return (
        <button type="button" onClick={() => closeDialog("done")}>
            Finish
        </button>
    );
}

beforeEach(() => useDialog.setState({ isDialogOpen: false, content: null, size: undefined, resolvePromise: null }));
afterEach(cleanup);

it("renders nothing until a dialog is opened", () => {
    const { container } = render(<GenericDialog />);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows opened content at the default width and resolves with the result it closes with", async () => {
    render(<GenericDialog />);
    let result: Promise<unknown> = Promise.resolve();
    act(() => {
        result = useDialog.getState().openDialog(<Content />);
    });
    const dialog = screen.getByRole("dialog");
    expect(dialog.style.maxWidth).toBe("555px");
    expect(dialog.style.width).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    await expect(result).resolves.toBe("done");
    expect(screen.queryByRole("dialog")).toBeNull();
});

it("sizes the dialog from its requested width, max width and max height", () => {
    render(<GenericDialog />);
    act(() => void useDialog.getState().openDialog(<Content />, { width: "800px", maxHeight: "90vh" }));
    expect(screen.getByRole("dialog").style.maxWidth).toBe("800px");
    expect(screen.getByRole("dialog").style.maxHeight).toBe("90vh");
    act(() => void useDialog.getState().openDialog(<Content />, { width: "800px", maxWidth: "95vw" }));
    expect(screen.getByRole("dialog").style.width).toBe("800px");
    expect(screen.getByRole("dialog").style.maxWidth).toBe("95vw");
});

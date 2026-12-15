import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EnvironmentVariableEditor } from "./environment-variable-editor";
// CodeMirror loads on demand. Loading it with the spec keeps that import out of the first test that shows it; the
// editor still renders its placeholder first.
import "./environment-code-editor";

// These read and edit the text itself; environment-variable-table.unit.spec.tsx covers the Table view.
beforeEach(() => localStorage.setItem("fp-variables-view", "raw"));
afterEach(() => localStorage.clear());

afterEach(cleanup);

it("retains preview visibility across editing and leaves value ownership with the caller", async () => {
    const changed = vi.fn();
    render(<EnvironmentVariableEditor value="TOKEN=secret" onChange={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Reveal values" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit variables" }));
    const input = await screen.findByRole("textbox", { name: "Variables" });
    expect(screen.queryByRole("button", { name: "Hide values" })).toBeNull();
    const view = EditorView.findFromDOM(input);
    if (!view) throw new Error("Editor did not mount");
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "TOKEN=replaced" } }));
    expect(changed).toHaveBeenCalledExactlyOnceWith("TOKEN=replaced");
    fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
    expect(screen.getByRole("textbox", { name: "Variables" }).textContent).toBe("TOKEN=secret");
    fireEvent.click(screen.getByRole("button", { name: "Hide values" }));
    expect(screen.getByRole("textbox", { name: "Variables" }).textContent).toBe("TOKEN=••••••••");
});

it("keeps an editable empty file distinct from a read-only empty preview", () => {
    const { rerender } = render(<EnvironmentVariableEditor value="" onChange={vi.fn()} />);
    expect(screen.getByText("No variables yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit variables" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reveal values" })).toBeNull();
    rerender(<EnvironmentVariableEditor value="" readOnly />);
    expect(screen.queryByRole("button", { name: "Edit variables" })).toBeNull();
});

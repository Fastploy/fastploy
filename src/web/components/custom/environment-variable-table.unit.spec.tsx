import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { EnvironmentVariableEditor } from "./environment-variable-editor";
import type { ReferenceOption } from "./reference-suggestions.utils";

afterEach(() => {
    cleanup();
    localStorage.clear();
});

/** `${{…`, spelled out so it isn't mistaken for a template placeholder. */
const open = (inner = "") => `$${"{{"}${inner}`;

/** The editor with its text kept as a form would, and every change it reports. */
function Editable({
    initial,
    onChange,
    references,
}: {
    initial: string;
    onChange: (value: string) => void;
    references?: ReferenceOption[];
}) {
    const [value, setValue] = useState(initial);
    return (
        <EnvironmentVariableEditor
            value={value}
            references={references}
            onChange={(next) => {
                setValue(next);
                onChange(next);
            }}
        />
    );
}

it("opens on the table, masking each value until it is shown or every value is revealed", () => {
    render(<EnvironmentVariableEditor value={"API_KEY=secret\nMODE=prod"} onChange={vi.fn()} />);

    expect((screen.getByRole("radio", { name: "Table" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Name of API_KEY") as HTMLInputElement).value).toBe("API_KEY");
    expect(screen.queryByLabelText("Value of API_KEY")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show the value of API_KEY" }));
    expect((screen.getByLabelText("Value of API_KEY") as HTMLTextAreaElement).value).toBe("secret");
    expect(screen.queryByLabelText("Value of MODE")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reveal values" }));
    expect((screen.getByLabelText("Value of MODE") as HTMLTextAreaElement).value).toBe("prod");
});

it("writes each edit, addition and removal back as the text", () => {
    const changed = vi.fn();
    render(<Editable initial={"A=1\nB=two words"} onChange={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Reveal values" }));

    fireEvent.change(screen.getByLabelText("Value of A"), { target: { value: "one" } });
    expect(changed).toHaveBeenLastCalledWith("A=one\nB='two words'");

    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    // A row without a name has no line yet, and stays while it is filled in.
    expect(changed).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Name of variable 3"), { target: { value: "C" } });
    fireEvent.change(screen.getByLabelText("Value of C"), { target: { value: "3" } });
    expect(changed).toHaveBeenLastCalledWith("A=one\nB='two words'\nC=3");

    fireEvent.click(screen.getByRole("button", { name: "Remove B" }));
    expect(changed).toHaveBeenLastCalledWith("A=one\nC=3");
    expect(screen.getByText("2 variables")).toBeTruthy();
});

it("says what is wrong with a name", () => {
    render(<Editable initial={"A=1\nB=2"} onChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Name of B"), { target: { value: "A" } });
    expect(screen.getByText("Another variable has this name; the last one wins.")).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("Name of A")[1], { target: { value: "2FA" } });
    expect(screen.getByText(/starting with a letter or underscore/)).toBeTruthy();
});

it("says when no quoting keeps a value, and writes a mark the server refuses instead of a shortened value", () => {
    const changed = vi.fn();
    render(<Editable initial="A=1" onChange={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Reveal values" }));
    fireEvent.change(screen.getByLabelText("Value of A"), { target: { value: "a'b\"c`d #e" } });
    expect(changed).toHaveBeenLastCalledWith("A=\0");
    expect(screen.getByText(/No quoting keeps this value/)).toBeTruthy();
});

it("reads the rows again when the text changes elsewhere, such as in the Raw view or an import", () => {
    const { rerender } = render(<EnvironmentVariableEditor value="A=1" onChange={vi.fn()} />);
    rerender(<EnvironmentVariableEditor value={"A=1\nIMPORTED=x"} onChange={vi.fn()} />);
    expect(screen.getByLabelText("Name of IMPORTED")).toBeTruthy();
});

it("remembers the view picked, and shows the same text in either", async () => {
    const { unmount } = render(<EnvironmentVariableEditor value="A=1" onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    expect(await screen.findByRole("button", { name: "Edit variables" })).toBeTruthy();
    expect(screen.queryByLabelText("Name of A")).toBeNull();
    unmount();

    render(<EnvironmentVariableEditor value="A=1" onChange={vi.fn()} />);
    expect((screen.getByRole("radio", { name: "Raw" }) as HTMLInputElement).checked).toBe(true);
});

it("shows people who may see names only a mask, with nothing to show or change", () => {
    render(
        <EnvironmentVariableEditor
            value="TOKEN="
            readOnly
            valuesHidden
            locks={[{ names: ["TOKEN"], label: "In fastploy.yaml" }]}
        />,
    );
    expect(screen.getByText("TOKEN")).toBeTruthy();
    expect(screen.getByText("••••••••")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show the value/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add variable" })).toBeNull();
    expect(screen.getByRole("img", { name: "In fastploy.yaml" })).toBeTruthy();
});

it("suggests reference variables once ${{ is typed, and puts the one picked in", () => {
    const changed = vi.fn();
    const references = [
        { service: "environment", name: "API_KEY", detail: "Shared variable" },
        { service: "postgres", name: "DATABASE_URL", detail: "Postgres" },
    ];
    render(<Editable initial="DB=" onChange={changed} references={references} />);
    fireEvent.click(screen.getByRole("button", { name: "Show the value of DB" }));
    const value = screen.getByLabelText("Value of DB") as HTMLTextAreaElement;

    const typed = open("post");
    fireEvent.change(value, { target: { value: typed, selectionStart: typed.length } });
    const list = screen.getByRole("listbox", { name: "Reference variables" });
    expect(
        within(list)
            .getAllByRole("option")
            .map((option) => option.textContent),
    ).toEqual(["postgres.DATABASE_URLPostgres"]);
    expect(value.getAttribute("aria-expanded")).toBe("true");

    fireEvent.keyDown(value, { key: "Enter" });
    expect(changed).toHaveBeenLastCalledWith(`DB=${open("postgres.DATABASE_URL")}}}`);
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.change(value, { target: { value: open(), selectionStart: 3 } });
    fireEvent.keyDown(value, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(value, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
});

it("suggests the reference variables that arrive after ${{ was typed", () => {
    const { rerender } = render(<Editable initial="DB=" onChange={vi.fn()} references={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Show the value of DB" }));
    const typed = open("post");
    fireEvent.change(screen.getByLabelText("Value of DB"), { target: { value: typed, selectionStart: typed.length } });
    expect(screen.queryByRole("listbox")).toBeNull();

    rerender(
        <Editable initial="DB=" onChange={vi.fn()} references={[{ service: "postgres", name: "DATABASE_URL" }]} />,
    );
    expect(within(screen.getByRole("listbox", { name: "Reference variables" })).getByRole("option").textContent).toBe(
        "postgres.DATABASE_URL",
    );
});

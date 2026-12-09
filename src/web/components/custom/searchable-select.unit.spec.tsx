import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SearchableSelect } from "./searchable-select";

beforeAll(() => {
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    Element.prototype.scrollIntoView ??= () => {};
});
afterEach(cleanup);

const items = [
    { value: "eu", label: "Europe", icon: <span>EU flag</span> },
    { value: "us", label: "United States" },
];

it("shows the placeholder until a value is chosen, then picks an item and closes", () => {
    const onChange = vi.fn();
    const { rerender } = render(
        <SearchableSelect value="" items={items} placeholder="Pick a region" onChange={onChange} />,
    );
    const trigger = screen.getByRole("button", { name: "Pick a region" });
    expect(trigger.querySelector(".text-tertiary")).toBeTruthy();
    fireEvent.click(trigger);
    expect(screen.queryByPlaceholderText("Search…")).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /United States/ }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("us");
    expect(screen.queryByRole("option")).toBeNull();

    rerender(<SearchableSelect value="eu" items={items} placeholder="Pick a region" onChange={onChange} />);
    const selected = screen.getByRole("button", { name: /Europe/ });
    expect(selected.textContent).toContain("EU flag");
    expect(selected.querySelector(".text-tertiary")).toBeNull();
    fireEvent.click(selected);
    const [europeCheck, usCheck] = screen
        .getAllByRole("option")
        .map((option) => option.querySelector("svg:last-child"));
    expect(europeCheck?.getAttribute("class")).toContain("opacity-100");
    expect(usCheck?.getAttribute("class")).toContain("opacity-0");
});

it("adds search for long lists and reports when nothing matches", () => {
    render(
        <SearchableSelect
            value=""
            items={items}
            placeholder="Pick a region"
            searchThreshold={2}
            searchPlaceholder="Find region"
            emptyMessage="No region."
            onChange={vi.fn()}
            disabled={false}
        />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pick a region" }));
    fireEvent.change(screen.getByPlaceholderText("Find region"), { target: { value: "mars" } });
    expect(screen.getByText("No region.")).toBeTruthy();
});

it("cannot be opened while disabled", () => {
    render(<SearchableSelect value="" items={items} placeholder="Pick a region" onChange={vi.fn()} disabled />);
    const trigger = screen.getByRole("button", { name: "Pick a region" }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
});

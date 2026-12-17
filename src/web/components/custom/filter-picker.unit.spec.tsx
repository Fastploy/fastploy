import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SearchPicker } from "./filter-picker";

beforeAll(() => {
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    Element.prototype.scrollIntoView ??= () => {};
});
afterEach(cleanup);

const zones = ["UTC", "Europe/Berlin", "America/New_York"].map((zone) => ({ value: zone, label: zone }));

it("finds a choice in a long list by its name, and picks it", () => {
    const onChange = vi.fn();
    render(
        <SearchPicker
            label="Time zone"
            value="UTC"
            choices={zones}
            onChange={onChange}
            searchLabel="Search time zones"
        />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Time zone: UTC" }));
    fireEvent.change(screen.getByPlaceholderText("Search time zones"), { target: { value: "berl" } });
    expect(screen.queryByRole("option", { name: /New_York/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /Europe\/Berlin/ }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("Europe/Berlin");
});

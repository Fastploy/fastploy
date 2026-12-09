import { cleanup, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { SimpleDataTable } from "./simple-data-table";

let routing = createTestRouter("/table-interactions");
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: routing.wrapper });
const data = [{ hidden: "Hidden", name: "Alpha", other: "Other" }];

beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    routing = createTestRouter("/table-interactions");
});
afterEach(cleanup);

it("keeps only the first visible column interactive and renders custom content", async () => {
    const clicked = vi.fn();
    render(
        <SimpleDataTable
            data={data}
            columns={[
                ["hidden", "Hidden", false],
                ["name", "Name", true, (item) => <strong>Rendered {item.name}</strong>],
                ["other", "Other", true],
            ]}
            onItemClick={clicked}
        />,
    );
    const target = await screen.findByRole("button", { name: "Rendered Alpha" });
    fireEvent.click(target);
    expect(clicked).toHaveBeenCalledExactlyOnceWith(data[0]);
    expect(within(screen.getByRole("cell", { name: "Other" })).queryByRole("button")).toBeNull();
    expect(routing.navigate).not.toHaveBeenCalled();
});

it("makes the first column a real link the whole row opens, ahead of the click callback", async () => {
    const clicked = vi.fn();
    const link = vi.fn((item: (typeof data)[number]) => `/items/${item.name}`);
    render(
        <SimpleDataTable
            data={data}
            columns={[
                ["name", "Name", true],
                ["other", "Other", true, () => <button type="button">Copy</button>],
            ]}
            onItemClick={clicked}
            onItemClickLink={link}
            actionCol={() => <button type="button">Menu</button>}
        />,
    );
    const target = await screen.findByRole("link", { name: "Alpha" });
    expect(target.getAttribute("href")).toBe("/items/Alpha");
    // Its overlay spans the row, which holds it; the row's other controls sit above the overlay.
    expect(target.hasAttribute("data-row-link")).toBe(true);
    expect(target.className).toContain("after:inset-0");
    expect(target.closest("tr")?.hasAttribute("data-row-target")).toBe(true);
    expect(screen.getByRole("button", { name: "Copy" }).hasAttribute("data-row-link")).toBe(false);
    expect(screen.queryByRole("button", { name: "Alpha" })).toBeNull();
    expect(link).toHaveBeenCalledWith(data[0]);
    expect(clicked).not.toHaveBeenCalled();
});

it("goes nowhere from a row the link callback gives no address", async () => {
    render(<SimpleDataTable data={data} columns={[["name", "Name", true]]} onItemClickLink={() => undefined} />);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: "Alpha" })).toBeNull();
});

it("labels each cell for the stacked phone layout: the first column is the title", async () => {
    render(
        <SimpleDataTable
            data={data}
            showSelectCheckbox
            columns={[
                ["hidden", "Hidden", false],
                ["name", "Name", true],
                ["other", "Other", true],
            ]}
            actionCol={() => "Menu"}
        />,
    );
    const cells = (await screen.findByText("Alpha")).closest("tr")?.querySelectorAll("td") ?? [];
    expect([...cells].map((cell) => [cell.dataset.cell, cell.dataset.label])).toEqual([
        ["select", undefined],
        ["primary", undefined],
        [undefined, "Other"],
        ["actions", undefined],
    ]);
    expect((await screen.findByText("Alpha")).closest("tr")?.hasAttribute("data-row-target")).toBe(false);
});

it("renders plain cells when no activation callback exists", async () => {
    render(<SimpleDataTable data={data} columns={[["name", "Name", true]]} />);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Alpha" })).toBeNull();
});

it("combines column filter options, keeps them across menu reopening, and clears them", async () => {
    const rows = [
        { hidden: "", name: "Alpha", other: "active" },
        { hidden: "", name: "Beta", other: "paused" },
        { hidden: "", name: "Gamma", other: "failed" },
    ];
    render(
        <SimpleDataTable
            data={rows}
            columns={[
                ["name", "Name", true],
                ["other", "State", true],
            ]}
            columnFilters={[
                { accessorKey: "other", filterLabel: "Active", filterFunction: (item) => item.other === "active" },
                { accessorKey: "other", filterLabel: "Paused", filterFunction: (item) => item.other === "paused" },
            ]}
        />,
    );
    const openFilters = async () =>
        fireEvent.pointerDown(await screen.findByRole("button", { name: "Filter options" }), {
            button: 0,
            ctrlKey: false,
        });
    const option = (name: string) => screen.getByRole("menuitemcheckbox", { name });
    const names = () =>
        screen
            .getAllByRole("row", { hidden: true })
            .slice(1)
            .map((row) => within(row).getAllByRole("cell", { hidden: true })[0].textContent);

    await openFilters();
    fireEvent.click(option("Active"));
    expect(names()).toEqual(["Alpha"]);
    fireEvent.click(option("Paused"));
    expect(names()).toEqual(["Alpha", "Beta"]);

    fireEvent.keyDown(option("Paused"), { key: "Escape" });
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
    await openFilters();
    expect(option("Active").getAttribute("aria-checked")).toBe("true");
    expect(option("Paused").getAttribute("aria-checked")).toBe("true");

    fireEvent.click(option("Active"));
    expect(names()).toEqual(["Beta"]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear filters/ }));
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
});

it("sorts and hides a column from its header menu", async () => {
    const rows = [
        { hidden: "", name: "Beta", other: "" },
        { hidden: "", name: "Alpha", other: "" },
    ];
    render(<SimpleDataTable data={rows} columns={[["name", "Name", true]]} />);
    const header = await screen.findByRole("button", { name: "Name" });
    const names = () => screen.getAllByRole("cell").map((cell) => cell.textContent);
    fireEvent.pointerDown(header, { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Asc" }));
    expect(names()).toEqual(["Alpha", "Beta"]);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Name" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Desc" }));
    expect(names()).toEqual(["Beta", "Alpha"]);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Name" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide" }));
    expect(screen.queryByRole("button", { name: "Name" })).toBeNull();
});

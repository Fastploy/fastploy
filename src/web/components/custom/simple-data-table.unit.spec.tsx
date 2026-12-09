import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import { type ReactElement, useState } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { SimpleDataTable } from "./simple-data-table";

const routing = createTestRouter("/table-test");
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: routing.wrapper });

type Item = { name: string; count: number; visible: boolean };
const data: Item[] = [
    { name: "Zulu10", count: 3, visible: true },
    { name: "Alpha2", count: 1, visible: false },
    { name: "Alpha10", count: 2, visible: true },
];
const columns: [string, string, boolean][] = [
    ["name", "Name", true],
    ["count", "Count", true],
];

beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
});
afterEach(cleanup);

function SelectionParent({ freshData, onSelect }: { freshData?: boolean; onSelect: () => void }) {
    const [selected, setSelected] = useState<Item[]>([]);
    return (
        <>
            <output aria-label="Selected count">{selected.length}</output>
            <SimpleDataTable
                data={freshData ? data.filter(() => true) : data}
                columns={columns}
                showSelectCheckbox
                onRowSelectionUpdate={(items) => {
                    onSelect();
                    setSelected(items);
                }}
            />
        </>
    );
}

it("notifies selection changes without looping through parent rerenders", async () => {
    let notifications = 0;
    const onSelect = () => {
        notifications++;
        if (notifications > 6) throw new Error("Selection callback repeated without a selection change");
    };
    render(<SelectionParent onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    await waitFor(() => expect(screen.getByLabelText("Selected count").textContent).toBe("3"));
    expect(notifications).toBe(1);
});

it("does not loop when the parent passes a new data array on every render", async () => {
    let notifications = 0;
    const onSelect = () => {
        notifications++;
        if (notifications > 6) throw new Error("Selection callback looped");
    };
    render(<SelectionParent freshData onSelect={onSelect} />);
    fireEvent.click(screen.getAllByRole("checkbox", { name: /Select row/ })[0] as HTMLElement);
    await waitFor(() => expect(screen.getByLabelText("Selected count").textContent).toBe("1"));
    expect(notifications).toBe(1);
});

it("restores stored sorting, page and hidden columns, and pages through the rest", async () => {
    localStorage.setItem(
        "table-test",
        JSON.stringify({
            columnVisibility: { count: false },
            sorting: [{ id: "name", desc: false }],
            paginationPageSize: 2,
        }),
    );
    sessionStorage.setItem("table-test", JSON.stringify({ paginationPageIndex: 1 }));
    render(<SimpleDataTable tableIdentifier="test" data={data} columns={columns} />);
    expect(screen.getByText("Zulu10")).toBeTruthy();
    expect(screen.queryByText("Alpha2")).toBeNull();
    expect(screen.queryByText("Count")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Go to previous page" }));
    await waitFor(() => expect(screen.getByText("Alpha2")).toBeTruthy());
    expect(JSON.parse(sessionStorage.getItem("table-test") ?? "{}")).toEqual({
        globalFilter: "",
        paginationPageIndex: 0,
    });
});

it("restores persisted view and searches custom rendered cells", async () => {
    localStorage.setItem(
        "table-v9-test",
        JSON.stringify({
            columnVisibility: { name: true, count: false },
            sorting: [{ id: "name", desc: false }],
            paginationPageSize: 2,
        }),
    );
    sessionStorage.setItem("table-v9-test", JSON.stringify({ globalFilter: "", paginationPageIndex: 0 }));
    const selected = vi.fn();
    render(
        <SimpleDataTable
            tableIdentifier="v9-test"
            data={data}
            columns={[
                [
                    "name",
                    "Name",
                    true,
                    (item) => (
                        <span>
                            {item.name} {item.visible ? "Enabled" : "Disabled"}
                        </span>
                    ),
                ],
                ["count", "Count", true],
            ]}
            showSelectCheckbox
            onRowSelectionUpdate={selected}
        />,
    );
    await waitFor(() => expect(screen.getByText("Alpha2 Disabled")).toBeTruthy());
    expect(screen.queryByText("Count")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Search…"), { target: { value: "Enabled" } });
    await waitFor(() => expect(screen.queryByText("Alpha2 Disabled")).toBeNull());
    expect(screen.getByText("Alpha10 Enabled")).toBeTruthy();
    expect(screen.getByText("Zulu10 Enabled")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    await waitFor(() => expect(selected).toHaveBeenLastCalledWith([data[0], data[2]]));
    expect(JSON.parse(sessionStorage.getItem("table-v9-test") ?? "{}")).toEqual({
        globalFilter: "Enabled",
        paginationPageIndex: 0,
    });
    expect(JSON.parse(localStorage.getItem("table-v9-test") ?? "{}").paginationPageSize).toBe(2);
});

it("uses defaults for corrupted stored views", () => {
    localStorage.setItem("table-test", "{broken");
    sessionStorage.setItem("table-test", JSON.stringify({ paginationPageIndex: -10 }));
    render(<SimpleDataTable tableIdentifier="test" data={data} columns={columns} />);
    expect(screen.getByText("Alpha2")).toBeTruthy();
    expect(screen.getByText("Count")).toBeTruthy();
});

it("renders and stays usable when access to storage itself is denied", () => {
    const blocked = () => {
        throw new DOMException("Storage blocked", "SecurityError");
    };
    const local = vi.spyOn(window, "localStorage", "get").mockImplementation(blocked);
    const session = vi.spyOn(window, "sessionStorage", "get").mockImplementation(blocked);
    try {
        render(<SimpleDataTable data={data} columns={columns} showSelectCheckbox />);
        fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
        expect(screen.getByText("Zulu10")).toBeTruthy();
    } finally {
        local.mockRestore();
        session.mockRestore();
    }
});

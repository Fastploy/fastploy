import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { type ConsoleColumn, ConsoleList } from "./console-list";

type Row = { id: string; name: string; seats: number };

const columns: ConsoleColumn<Row>[] = [
    { key: "name", head: "Name", grow: true, sort: (row) => row.name, cell: (row) => row.name },
    { key: "seats", head: "Seats", num: true, optional: true, sort: (row) => row.seats, cell: (row) => row.seats },
];

const pager = { text: "3 older operations", actions: <a href="/operator/operations">Newest</a> };

function renderList(rows: Row[], props: Partial<Parameters<typeof ConsoleList<Row>>[0]> = {}) {
    const { wrapper: Routing } = createTestRouter("/operator/operations");
    return render(
        <ConsoleList
            id="spec"
            rows={rows}
            rowKey={(row) => row.id}
            columns={columns}
            label="Rows"
            search="Search rows…"
            empty={{ title: "No rows yet" }}
            text={(row) => row.name}
            {...props}
        />,
        {
            wrapper: ({ children }) => (
                <Routing>
                    <TooltipProvider>{children}</TooltipProvider>
                </Routing>
            ),
        },
    );
}

const rows: Row[] = [
    { id: "b", name: "Beta", seats: 2 },
    { id: "a", name: "Alpha", seats: 9 },
];

afterEach(() => {
    cleanup();
    window.localStorage.clear();
});

it("keeps the server's pager on a page with no rows, so Newest stays in reach", () => {
    renderList([], { pager });
    expect(screen.getByText("No rows yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Newest" })).toBeTruthy();
});

it("keeps the pager when a search leaves no rows", () => {
    renderList(rows, { pager });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search rows…" }), { target: { value: "zzz" } });
    expect(screen.getByText("No results match your search.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Newest" })).toBeTruthy();
});

it("sorts by a text column and remembers the sort and the columns for the next visit", () => {
    const first = renderList(rows);
    const names = () =>
        screen
            .getAllByRole("row")
            .slice(1)
            .map((row) => row.querySelector("td")?.textContent);
    expect(names()).toEqual(["Beta", "Alpha"]);
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    expect(names()).toEqual(["Alpha", "Beta"]);
    first.unmount();
    renderList(rows);
    expect(names()).toEqual(["Alpha", "Beta"]);
    expect(JSON.parse(window.localStorage.getItem("console-list-spec") ?? "{}")).toEqual({
        sort: { key: "name", dir: 1 },
        hidden: [],
    });
});

it("puts the tools' height on the list's outer box, which stays while rows come and go", () => {
    const { container } = renderList(rows);
    const outer = container.querySelector<HTMLElement>(".op-tools")?.parentElement;
    expect(outer?.style.getPropertyValue("--tools-h")).toBe("0px");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search rows…" }), { target: { value: "zzz" } });
    expect(container.querySelector(".op-tools")?.parentElement).toBe(outer);
    expect(outer?.style.getPropertyValue("--tools-h")).toBe("0px");
});

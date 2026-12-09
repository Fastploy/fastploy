import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { usePagedItems } from "./use-paged-items";

function List({ count, grid }: { count: number; grid?: boolean }) {
    const { items, pager } = usePagedItems(
        Array.from({ length: count }, (_, index) => `Item ${index + 1}`),
        { grid },
    );
    return (
        <>
            <ul>
                {items.map((item) => (
                    <li key={item}>{item}</li>
                ))}
            </ul>
            {pager}
        </>
    );
}

afterEach(cleanup);

it("shows a list that fits on one page without a pager", () => {
    render(<List count={10} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(screen.queryByRole("navigation", { name: "Pages" })).toBeNull();
});

it("pages a longer list ten at a time", () => {
    render(<List count={23} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(screen.getByText("Page 1 of 3")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(screen.getByText("Item 11")).toBeTruthy();
    expect(screen.getByText("Page 2 of 3")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Go to last page" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Go to next page" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("button", { name: "Go to previous page" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to first page" }));
    expect(screen.getByText("Page 1 of 3")).toBeTruthy();
});

function RevealingList({ reveal }: { reveal?: string }) {
    const { items, pager } = usePagedItems(
        Array.from({ length: 23 }, (_, index) => `Item ${index + 1}`),
        { reveal: (item) => item === reveal },
    );
    return (
        <>
            <ul>
                {items.map((item) => (
                    <li key={item}>{item}</li>
                ))}
            </ul>
            {pager}
        </>
    );
}

it("turns to the page of the item it must keep in view, whenever that item changes", () => {
    const { rerender } = render(<RevealingList reveal="Item 15" />);
    expect(screen.getByText("Page 2 of 3")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Go to previous page" }));
    expect(screen.getByText("Page 1 of 3")).toBeTruthy();

    rerender(<RevealingList reveal="Item 22" />);
    expect(screen.getByText("Page 3 of 3")).toBeTruthy();
    rerender(<RevealingList />);
    expect(screen.getByText("Page 3 of 3")).toBeTruthy();
});

it("pages a grid of cards twelve at a time", () => {
    render(<List count={13} grid />);
    expect(screen.getAllByRole("listitem")).toHaveLength(12);
    expect(screen.getByText("Page 1 of 2")).toBeTruthy();
});

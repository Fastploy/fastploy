import { pageOf } from "./pagination.utils";

const items = Array.from({ length: 23 }, (_, index) => index);

it("cuts a list into pages", () => {
    expect(pageOf(items, 0, 10)).toEqual({ items: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], pageIndex: 0, pageCount: 3 });
    expect(pageOf(items, 2, 10)).toEqual({ items: [20, 21, 22], pageIndex: 2, pageCount: 3 });
});

it("shows the last page when the list shrank under the current one", () => {
    expect(pageOf(items.slice(0, 12), 2, 10)).toEqual({ items: [10, 11], pageIndex: 1, pageCount: 2 });
});

it("has one empty page for an empty list", () => {
    expect(pageOf([], 0, 10)).toEqual({ items: [], pageIndex: 0, pageCount: 1 });
});

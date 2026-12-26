import * as fc from "fast-check";
import { decodeCursor } from "@/shared/api/paging";
import { cursorWhere, pageRead, takePage } from "./cursor-page.utils";

type Row = { id: string; createdAt: Date };

/** What PostgreSQL does with `pageRead`: the rows `cursorWhere` keeps, newest first and then by ID, `take` deep. */
function read(rows: Row[], { where, take }: ReturnType<typeof pageRead>) {
    const after = (row: Row) => {
        if (!("OR" in where)) return true;
        const [older, sameTime] = where.OR as [{ createdAt: { lt: Date } }, { createdAt: Date; id: { lt: string } }];
        return (
            row.createdAt < older.createdAt.lt ||
            (row.createdAt.getTime() === sameTime.createdAt.getTime() && row.id < sameTime.id.lt)
        );
    };
    return rows
        .filter(after)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .slice(0, take);
}

function pageThrough(rows: Row[], limit: number) {
    const pages: Row[][] = [];
    let cursor: string | null = null;
    do {
        const page: { items: Row[]; nextCursor: string | null } = takePage(
            read(rows, pageRead(cursor ? decodeCursor(cursor) : undefined, limit)),
            limit,
        );
        pages.push(page.items);
        cursor = page.nextCursor;
    } while (cursor && pages.length <= rows.length + 1);
    return pages;
}

describe("cursor pages", () => {
    it("never skips or repeats a row across pages, also when many share a createdAt", async () => {
        // Few distinct times, so ties are common; IDs are unique, as primary keys are.
        const rows = fc.uniqueArray(
            fc.record({ id: fc.string({ minLength: 1, maxLength: 6 }), second: fc.integer({ min: 0, max: 4 }) }),
            { selector: ({ id }) => id, maxLength: 60 },
        );
        await fc.assert(
            fc.property(rows, fc.integer({ min: 1, max: 12 }), (generated, limit) => {
                const table = generated.map(({ id, second }) => ({
                    id,
                    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
                }));
                const pages = pageThrough(table, limit);
                const seen = pages.flat();
                expect(seen.map(({ id }) => id)).toEqual(
                    read(table, pageRead(undefined, table.length)).map(({ id }) => id),
                );
                expect(pages.slice(0, -1).every((page) => page.length === limit)).toBe(true);
            }),
        );
    });

    it("reads one row more than the page to know whether another follows", () => {
        expect(pageRead(undefined, 50)).toEqual({
            where: {},
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 51,
        });
        const createdAt = new Date("2026-11-24T08:00:00.000Z");
        expect(cursorWhere({ createdAt, id: "b" })).toEqual({
            OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: "b" } }],
        });
        const rows = [
            { id: "c", createdAt },
            { id: "b", createdAt },
        ];
        expect(takePage(rows, 2)).toEqual({ items: rows, nextCursor: null });
        const first = takePage(rows, 1);
        expect(first.items).toEqual([rows[0]]);
        expect(decodeCursor(first.nextCursor ?? "")).toEqual({ createdAt, id: "c" });
    });
});

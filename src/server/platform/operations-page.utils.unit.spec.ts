import { encodeCursor } from "@/shared/api/paging";
import {
    cutOperationsPage,
    OPERATION_KINDS,
    type OperationKind,
    type OperationsCursor,
    operationsAfter,
    parseOperationsCursor,
    serializeOperationsCursor,
} from "./operations-page.utils";

type Row = { id: string; createdAt: Date };
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

/** What the database does with `operationsAfter`: the rows after the cursor, newest first, one page deep. */
function read(rows: Row[], where: ReturnType<typeof operationsAfter>, take: number) {
    const createdMatches = (time: Date, created: Date | { lt?: Date; lte?: Date } | undefined) => {
        if (!created) return true;
        if (created instanceof Date) return time.getTime() === created.getTime();
        return (!created.lt || time < created.lt) && (!created.lte || time <= created.lte);
    };
    const matches = (row: Row, condition: Record<string, unknown>): boolean => {
        if ("OR" in condition) return (condition.OR as Record<string, unknown>[]).some((one) => matches(row, one));
        const id = condition.id as { lt: string } | undefined;
        return createdMatches(row.createdAt, condition.createdAt as Date | undefined) && (!id || row.id < id.lt);
    };
    return rows
        .filter((row) => matches(row, where))
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() || (left.id < right.id ? 1 : -1))
        .slice(0, take);
}

/** Pages through every kind the way the Operations list does, returning each page's rows. */
function pageThrough(tables: Record<OperationKind, Row[]>, size: number) {
    const pages: Row[][] = [];
    let cursor: OperationsCursor | undefined;
    do {
        const kinds = Object.fromEntries(
            OPERATION_KINDS.map((kind) => [kind, read(tables[kind], operationsAfter(kind, cursor), size + 1)]),
        ) as Record<OperationKind, Row[]>;
        const cut = cutOperationsPage(kinds, size);
        pages.push(OPERATION_KINDS.flatMap((kind) => cut.page[kind]));
        cursor = cut.nextCursor;
    } while (cursor && pages.length < 20);
    return pages;
}

const empty = (): Record<OperationKind, Row[]> =>
    Object.fromEntries(OPERATION_KINDS.map((kind) => [kind, []])) as unknown as Record<OperationKind, Row[]>;

describe("Operations paging", () => {
    it("never skips or repeats operations that share the page's last millisecond, across kinds", () => {
        const tables = empty();
        // 130 operations in one millisecond, spread over three kinds, more than two pages of them.
        for (let index = 0; index < 130; index++) {
            const kind = OPERATION_KINDS[index % 3];
            tables[kind].push({ id: `${kind}-${String(index).padStart(3, "0")}`, createdAt: at(5) });
        }
        tables.backupRuns.push({ id: "older", createdAt: at(1) });
        const pages = pageThrough(tables, 50);
        expect(pages.map((page) => page.length)).toEqual([50, 50, 31]);
        const seen = pages.flat().map(({ id }) => id);
        expect(new Set(seen).size).toBe(131);
        expect(seen.at(-1)).toBe("older");
    });

    it("keeps the newest operations of every kind, so a busy kind can't push recent ones out", () => {
        const tables = empty();
        for (let second = 1; second <= 9; second++) tables.backupRuns.push({ id: `b${second}`, createdAt: at(second) });
        tables.appDeployments.push({ id: "d1", createdAt: at(30) }, { id: "d2", createdAt: at(20) });
        const [first] = pageThrough(tables, 4);
        expect(first.map(({ id }) => id).sort()).toEqual(["b8", "b9", "d1", "d2"]);
    });

    it("keeps one page whole while it fits", () => {
        const kinds = { ...empty(), appDeployments: [{ id: "a", createdAt: at(1) }] };
        expect(cutOperationsPage(kinds, 3)).toEqual({ page: kinds, nextCursor: undefined });
        expect(operationsAfter("appDeployments", undefined)).toEqual({});
    });

    it("round-trips the cursor through the address, accepting only a real one", () => {
        const cursor: OperationsCursor = { createdAt: at(5), kind: "restoreRuns", id: "run-1" };
        expect(parseOperationsCursor(serializeOperationsCursor(cursor))).toEqual(cursor);
        expect(parseOperationsCursor("yesterday~restoreRuns~run-1")).toBeUndefined();
        expect(parseOperationsCursor(`${at(5).toISOString()}~tables~run-1`)).toBeUndefined();
        expect(parseOperationsCursor(`${at(5).toISOString()}~restoreRuns~`)).toBeUndefined();
        expect(parseOperationsCursor(["x"])).toBeUndefined();
        // A cursor of a list without kinds is not one of this list's.
        expect(parseOperationsCursor(encodeCursor({ createdAt: at(5), id: "run-1" }))).toBeUndefined();
        expect(parseOperationsCursor(undefined)).toBeUndefined();
    });
});

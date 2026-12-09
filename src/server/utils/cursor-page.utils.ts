import { type Cursor, encodeCursor } from "@/shared/api/paging";

type Timed = { id: string; createdAt: Date };

/** Ties of time continue after its ID. */
export function cursorWhere(cursor: Pick<Cursor, "createdAt" | "id"> | undefined) {
    if (!cursor) return {};
    return { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] };
}

/** One row more than the page to know if another follows. */
export function pageRead(cursor: Pick<Cursor, "createdAt" | "id"> | undefined, limit: number) {
    return {
        where: cursorWhere(cursor),
        orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
        take: limit + 1,
    };
}

export function takePage<T extends Timed>(rows: T[], limit: number): { items: T[]; nextCursor: string | null } {
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
        items,
        nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
    };
}

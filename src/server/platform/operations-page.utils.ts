import { cursorWhere, pageRead } from "@/server/utils/cursor-page.utils";
import { decodeCursor, encodeCursor } from "@/shared/api/paging";

const OPERATIONS_PAGE_SIZE = 50;

/** Later kinds come first on a tie of time. */
export const OPERATION_KINDS = [
    "appDeployments",
    "stackDeployments",
    "backupRuns",
    "restoreRuns",
    "lifecycleOperations",
] as const;

export type OperationKind = (typeof OPERATION_KINDS)[number];

/** By time, kind and ID, so the next page starts exactly after it. */
export type OperationsCursor = { createdAt: Date; kind: OperationKind; id: string };

type Timed = { id: string; createdAt: Date };

const rank = (kind: OperationKind) => OPERATION_KINDS.indexOf(kind);

/**
 * Within the cursor's millisecond, a kind ranked below the cursor's comes after it whole, one ranked above came before
 * it, and the cursor's own kind continues after its ID.
 */
export function operationsAfter(kind: OperationKind, cursor: OperationsCursor | undefined) {
    if (!cursor) return {};
    if (rank(kind) < rank(cursor.kind)) return { createdAt: { lte: cursor.createdAt } };
    if (rank(kind) > rank(cursor.kind)) return { createdAt: { lt: cursor.createdAt } };
    return cursorWhere(cursor);
}

/** One more than a page, to know there is more. */
export function operationsRead(kind: OperationKind, cursor: OperationsCursor | undefined) {
    return { ...pageRead(undefined, OPERATIONS_PAGE_SIZE), where: operationsAfter(kind, cursor) };
}

/**
 * Each kind was read one page deep, so the newest `size` overall are all there. A stable sort by time and kind keeps
 * each kind's own order by ID.
 */
export function cutOperationsPage<TKinds extends Record<OperationKind, Timed[]>>(
    kinds: TKinds,
    size = OPERATIONS_PAGE_SIZE,
): { page: TKinds; nextCursor: OperationsCursor | undefined } {
    const merged = OPERATION_KINDS.flatMap((kind) => kinds[kind].map((item) => ({ kind, item }))).sort(
        (left, right) =>
            right.item.createdAt.getTime() - left.item.createdAt.getTime() || rank(right.kind) - rank(left.kind),
    );
    if (merged.length <= size) return { page: kinds, nextCursor: undefined };
    const kept = new Set(merged.slice(0, size).map(({ item }) => item));
    const last = merged[size - 1];
    const page = { ...kinds };
    for (const kind of OPERATION_KINDS)
        page[kind] = kinds[kind].filter((item) => kept.has(item)) as TKinds[typeof kind];
    return { page, nextCursor: { createdAt: last.item.createdAt, kind: last.kind, id: last.item.id } };
}

/** An opaque cursor that names its kind. */
export function serializeOperationsCursor(cursor: OperationsCursor) {
    return encodeCursor(cursor);
}

/** Undefined for the newest page or one this list did not give out. */
export function parseOperationsCursor(value: string | string[] | undefined): OperationsCursor | undefined {
    if (typeof value !== "string") return undefined;
    const cursor = decodeCursor(value, OPERATION_KINDS);
    return cursor?.kind ? { ...cursor, kind: cursor.kind as OperationKind } : undefined;
}

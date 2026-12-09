import * as z from "zod";

/**
 * By time and ID, so the next page starts exactly after it, ties included. A list that merges several kinds of row also
 * names the row's kind.
 */
export type Cursor = { createdAt: Date; id: string; kind?: string };

const cursorJson = z.strictObject({
    createdAt: z.iso.datetime().transform((value) => new Date(value)),
    id: z.string().min(1).max(200),
    kind: z.string().min(1).optional(),
});

function toBase64Url(text: string) {
    const bytes = new TextEncoder().encode(text);
    return btoa(String.fromCharCode(...bytes))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
}

function fromBase64Url(value: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
    try {
        const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
        return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
    } catch {
        return undefined;
    }
}

/** Opaque and URL-safe: base64url JSON. */
export function encodeCursor({ createdAt, id, kind }: Cursor): string {
    return toBase64Url(JSON.stringify({ createdAt: createdAt.toISOString(), id, ...(kind ? { kind } : {}) }));
}

/** `undefined` for one this list did not make. A list without `kinds` takes no cursor that names one. */
export function decodeCursor(value: string, kinds: readonly string[] = []): Cursor | undefined {
    const text = fromBase64Url(value);
    if (text === undefined) return undefined;
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch {
        return undefined;
    }
    const parsed = cursorJson.safeParse(json);
    if (!parsed.success) return undefined;
    const { kind, ...cursor } = parsed.data;
    if (kind === undefined) return kinds.length ? undefined : cursor;
    return kinds.includes(kind) ? { ...cursor, kind } : undefined;
}

/** A bad cursor is a validation error, answered with 422. */
function cursorParameter(kinds: readonly string[] = []) {
    return z.string().transform((value, context): Cursor => {
        const cursor = decodeCursor(value, kinds);
        if (cursor) return cursor;
        context.addIssue({ code: "custom", message: "This cursor is not one this list gave out." });
        return z.NEVER;
    });
}

const DEFAULT_PAGE_SIZE = 50;
const LARGEST_PAGE_SIZE = 100;

/** `limit` is 1 to 100, default 50. Nothing is filtered on the client. */
export function pageQuery<F extends z.ZodRawShape = Record<never, never>>(
    filters: F = {} as F,
    { kinds = [] }: { kinds?: readonly string[] } = {},
) {
    return z.object({
        cursor: cursorParameter(kinds).optional(),
        limit: z.coerce.number().int().min(1).max(LARGEST_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
        ...filters,
    });
}

/** Newest first, with the next page's cursor, `null` on the last. */
export function page<T extends z.ZodType>(item: T) {
    return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}

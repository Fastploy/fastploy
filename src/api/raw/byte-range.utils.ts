type ByteRange = { start: number; end: number };

/**
 * The bytes a request asks for (RFC 9110, section 14). Undefined means the whole file: without a `Range`, for several
 * ranges or one that cannot be read, which a server may ignore, and for an `If-Range` that names another file.
 */
export function byteRangeOf(
    headers: Headers,
    file: { size: number; etag: string },
): ByteRange | "unsatisfiable" | undefined {
    const [, first, last] = headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/) ?? [];
    if (first === undefined || last === undefined || (first === "" && last === "")) return undefined;
    const expected = headers.get("if-range");
    if (expected && expected !== file.etag) return undefined;
    const start = first === "" ? Math.max(0, file.size - Number(last)) : Number(first);
    const end = first === "" || last === "" ? file.size - 1 : Math.min(Number(last), file.size - 1);
    if (last !== "" && first !== "" && Number(last) < start) return undefined;
    return start > end ? "unsatisfiable" : { start, end };
}

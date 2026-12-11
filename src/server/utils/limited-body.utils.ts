type Body = ReadableStream<Uint8Array> | null;

/**
 * Bytes up to a limit in one growing buffer: a sender that splits them into tiny chunks would otherwise cost an object
 * each, many times the bytes themselves.
 */
export class HeldBytes {
    private bytes = Buffer.alloc(0);
    private size = 0;

    constructor(private readonly limit: number) {}

    /** False, keeping what it had, once `chunk` would go past the limit. */
    add(chunk: Uint8Array): boolean {
        const size = this.size + chunk.byteLength;
        if (size > this.limit) return false;
        if (size > this.bytes.byteLength) {
            const grown = Buffer.allocUnsafeSlow(Math.min(this.limit, Math.max(size, this.bytes.byteLength * 2)));
            this.bytes.copy(grown, 0, 0, this.size);
            this.bytes = grown;
        }
        this.bytes.set(chunk, this.size);
        this.size = size;
        return true;
    }

    /** Starts over. What it returns is valid until the next `add`. */
    take(): Buffer<ArrayBuffer> {
        const taken = this.bytes.subarray(0, this.size);
        this.size = 0;
        return taken;
    }
}

/** Undefined once past `limit` bytes: the read stops and the rest is never held, whatever `Content-Length` said. */
export async function bytesWithin({ body }: { body: Body }, limit: number): Promise<Buffer<ArrayBuffer> | undefined> {
    const held = new HeldBytes(limit);
    if (!body) return held.take();
    const reader = body.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
        if (held.add(read.value)) continue;
        await reader.cancel();
        return undefined;
    }
    return held.take();
}

const NEWLINE = 0x0a;

/**
 * The whole lines of `body`, without the empty ones. Throws what `tooLarge` makes on a line or a body past its limit,
 * and ends the request once its reader stops.
 */
export async function* linesWithin(
    body: ReadableStream<Uint8Array>,
    limits: { line: number; total: number },
    tooLarge: () => Error,
): AsyncGenerator<string> {
    const line = new HeldBytes(limits.line);
    const keep = (part: Uint8Array) => {
        if (!line.add(part)) throw tooLarge();
    };
    const reader = body.getReader();
    let total = 0;
    try {
        for (let read = await reader.read(); !read.done; read = await reader.read()) {
            const chunk = read.value;
            total += chunk.byteLength;
            if (total > limits.total) throw tooLarge();
            let start = 0;
            for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
                keep(chunk.subarray(start, end));
                start = end + 1;
                const text = line.take().toString("utf8");
                if (text) yield text;
            }
            keep(chunk.subarray(start));
        }
        const last = line.take().toString("utf8");
        if (last) yield last;
    } finally {
        // A body that failed already told the reader why.
        await reader.cancel().catch(() => undefined);
    }
}

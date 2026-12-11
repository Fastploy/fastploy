import { bytesWithin, HeldBytes, linesWithin } from "./limited-body.utils";

const encoder = new TextEncoder();

function bodyOf(chunks: string[]) {
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            const chunk = chunks.shift();
            if (chunk === undefined) controller.close();
            else controller.enqueue(encoder.encode(chunk));
        },
        cancel: cancelled,
    });
    return { body, cancelled };
}

async function linesOf(chunks: string[], limits = { line: 8, total: 100 }) {
    const { body, cancelled } = bodyOf(chunks);
    const lines: string[] = [];
    let error: unknown;
    try {
        for await (const line of linesWithin(body, limits, () => new Error("too large"))) lines.push(line);
    } catch (caught) {
        error = caught;
    }
    return { lines, error, cancelled };
}

describe("bytesWithin", () => {
    it("reads a body up to the limit, and stops past it", async () => {
        expect(String(await bytesWithin(bodyOf(["12", "345"]), 5))).toBe("12345");
        expect(String(await bytesWithin({ body: null }, 5))).toBe("");
        const long = bodyOf(["123", "456", "789"]);
        await expect(bytesWithin(long, 5)).resolves.toBeUndefined();
        expect(long.cancelled).toHaveBeenCalledOnce();
    });
});

describe("HeldBytes", () => {
    it("holds a million one-byte chunks as their bytes, and takes none past its limit", () => {
        const held = new HeldBytes(1_000_000);
        const byte = encoder.encode("x");
        for (let count = 0; count < 1_000_000; count++) held.add(byte);
        expect(held.add(byte)).toBe(false);
        const bytes = held.take();
        expect(bytes.byteLength).toBe(1_000_000);
        expect(bytes.buffer.byteLength).toBeLessThanOrEqual(1_000_000);
        expect(held.take().byteLength).toBe(0);
    });
});

describe("linesWithin", () => {
    it("joins a line from its chunks, characters split between them included", async () => {
        const snowman = encoder.encode("☃");
        const split = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(snowman.subarray(0, 1));
                controller.enqueue(snowman.subarray(1));
                controller.close();
            },
        });
        const lines: string[] = [];
        for await (const line of linesWithin(split, { line: 8, total: 100 }, () => new Error())) lines.push(line);
        expect(lines).toEqual(["☃"]);
        expect((await linesOf(["one\ntw", "o\n\nthr", "ee"])).lines).toEqual(["one", "two", "three"]);
    });

    it("gives what it read, then fails, on a line or a body past its limit", async () => {
        const line = await linesOf(["one\n", "123456", "789", "never"]);
        expect(line.lines).toEqual(["one"]);
        expect(line.error).toEqual(new Error("too large"));
        expect(line.cancelled).toHaveBeenCalledOnce();

        const body = await linesOf(["one\n", "two\n", "six\n"], { line: 8, total: 8 });
        expect(body.lines).toEqual(["one", "two"]);
        expect(body.error).toEqual(new Error("too large"));
    });

    it("ends the request once its reader stops", async () => {
        const { body, cancelled } = bodyOf(["one\n", "two\n"]);
        for await (const _line of linesWithin(body, { line: 8, total: 100 }, () => new Error())) break;
        expect(cancelled).toHaveBeenCalledOnce();
    });
});

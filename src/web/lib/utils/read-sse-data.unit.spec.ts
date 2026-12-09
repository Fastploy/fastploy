import { readSseData } from "./read-sse-data";

async function frames(...chunks: string[]) {
    async function* source() {
        yield* chunks;
    }
    const result: string[] = [];
    for await (const frame of readSseData(source())) result.push(frame);
    return result;
}

it("emits complete frames across chunks while ignoring heartbeats", async () => {
    expect(await frames('data: "first"\n\n: heartbeat\n\nda', 'ta: "second"\n\n')).toEqual(['"first"', '"second"']);
});

it("returns multiple complete CRLF frames from one chunk", async () => {
    expect(await frames('data: {"id":1}\r\n\r\ndata: {"id":2}\r\n\r\n')).toEqual(['{"id":1}', '{"id":2}']);
});

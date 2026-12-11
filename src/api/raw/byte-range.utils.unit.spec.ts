import { byteRangeOf } from "./byte-range.utils";

const file = { size: 100, etag: '"archive"' };
const ask = (range?: string, ifRange?: string) =>
    byteRangeOf(new Headers({ ...(range ? { range } : {}), ...(ifRange ? { "if-range": ifRange } : {}) }), file);

it.each([
    ["bytes=0-", { start: 0, end: 99 }],
    ["bytes=40-", { start: 40, end: 99 }],
    ["bytes=40-59", { start: 40, end: 59 }],
    ["bytes=40-400", { start: 40, end: 99 }],
    ["bytes=-10", { start: 90, end: 99 }],
    ["bytes=-400", { start: 0, end: 99 }],
    ["bytes=100-", "unsatisfiable"],
    ["bytes=-0", "unsatisfiable"],
])("reads %s", (range, expected) => {
    expect(ask(range)).toEqual(expected);
});

it.each([undefined, "bytes=-", "bytes=0-1,5-6", "items=0-1", "bytes=9-5"])("sends the whole file for %s", (range) => {
    expect(ask(range)).toBeUndefined();
});

it("goes on with the same file only", () => {
    expect(ask("bytes=40-", '"archive"')).toEqual({ start: 40, end: 99 });
    expect(ask("bytes=40-", '"another"')).toBeUndefined();
});

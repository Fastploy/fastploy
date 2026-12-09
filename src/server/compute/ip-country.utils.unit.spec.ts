import { candidateMonths, parseDbIpCountryCsv } from "./ip-country.utils";

const codes = Array.from({ length: 26 * 9 }, (_, index) =>
    String.fromCharCode(65 + Math.floor(index / 9), 65 + (index % 9)),
);

function dbIpCsv() {
    const lines = ["0.0.0.0,0.255.255.255,ZZ"];
    for (let index = 0; index < 300_000; index++) {
        const a = 1 + Math.floor(index / 65_536);
        const b = Math.floor(index / 256) % 256;
        const c = index % 256;
        lines.push(`${a}.${b}.${c}.0,${a}.${b}.${c}.255,${codes[index % codes.length]}`);
    }
    lines.push("2001:200::,2001:200:ffff:ffff:ffff:ffff:ffff:ffff,JP", "9.9.9.9,9.9.9.9,US", "");
    return lines.join("\n");
}

describe("parseDbIpCountryCsv", () => {
    // A smaller file is refused by design. Takes about 0.25 s, and up to twenty times that on a busy CI runner under
    // coverage.
    it("groups each country's ranges and skips unassigned space", { timeout: 30_000 }, () => {
        const countries = parseDbIpCountryCsv(dbIpCsv());
        expect(countries.has("ZZ")).toBe(false);
        expect(countries.size).toBe(codes.length + 2);
        expect(countries.get("JP")?.split("\n")).toContain("2001:200::-2001:200:ffff:ffff:ffff:ffff:ffff:ffff");
        expect(countries.get("US")?.split("\n")).toEqual(["9.9.9.9"]);
        expect(countries.get("AA")?.split("\n")[0]).toBe("1.0.0.0-1.0.0.255");
        const ranges = [...countries.values()].reduce((total, list) => total + list.split("\n").length, 0);
        expect(ranges).toBe(300_002);
    });

    it.each([
        ["an extra column", "1.0.0.0,1.0.0.255,AU,Sydney"],
        ["a country name", "1.0.0.0,1.0.0.255,Australia"],
        ["mixed families", "1.0.0.0,2001::,AU"],
        ["a quoted value", '"1.0.0.0","1.0.0.255","AU"'],
    ])("refuses a file with %s", (_, line) => {
        expect(() => parseDbIpCountryCsv(`9.9.9.9,9.9.9.9,US\n${line}\n1.0.0.0,1.0.0.255,AU\n`)).toThrow(
            /unexpected line 2:/,
        );
    });

    it("refuses a cut-off file", () => {
        const cutOff = Array.from({ length: 1000 }, (_, index) => `1.0.${index >> 8}.${index & 255},1.0.0.255,AU`);
        expect(() => parseDbIpCountryCsv(cutOff.join("\n"))).toThrow("only 1000 ranges in 1 countries");
    });
});

it("tries this month's file first and last month's while DB-IP has not published the new one", () => {
    expect(candidateMonths(new Date("2026-10-01T00:30:00Z"))).toEqual(["2026-10", "2026-09"]);
    expect(candidateMonths(new Date("2026-01-15T00:00:00Z"))).toEqual(["2026-01", "2025-12"]);
});

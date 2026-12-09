import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const { findUnique, upsert, parse } = vi.hoisted(() => ({ findUnique: vi.fn(), upsert: vi.fn(), parse: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { ipCountryDataset: { findUnique, upsert } } } }));
// The parser has its own spec with a complete-size file; here a small file stands in for one it accepts.
vi.mock("./ip-country.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./ip-country.utils")>()),
    parseDbIpCountryCsv: parse,
}));

import ipCountryService from "./ip-country.service";

const csv = "1.0.0.0,1.0.0.255,AU\n8.8.8.0,8.8.8.255,US\n9.9.9.9,9.9.9.9,US\n";
const countries = new Map([
    ["AU", "1.0.0.0-1.0.0.255"],
    ["US", "8.8.8.0-8.8.8.255\n9.9.9.9"],
]);
const gzipped = gzipSync(csv);

beforeEach(() => {
    findUnique.mockReset();
    upsert.mockReset();
    parse.mockReset().mockImplementation((text: string) => {
        if (text !== csv) throw new Error(`DB-IP country data has an unexpected line 1: ${text.slice(0, 80)}`);
        return countries;
    });
    vi.unstubAllGlobals();
    (globalThis as { fastployCountryRanges?: unknown }).fastployCountryRanges = undefined;
});

describe("refresh", () => {
    it("downloads this month's file once and stores it with its checksum", async () => {
        findUnique.mockResolvedValueOnce(null);
        const fetch = vi.fn().mockResolvedValue(new Response(new Uint8Array(gzipped)));
        vi.stubGlobal("fetch", fetch);

        await expect(ipCountryService.refresh(new Date("2026-10-23T00:00:00Z"))).resolves.toBe(true);

        expect(fetch).toHaveBeenCalledWith(
            "https://download.db-ip.com/free/dbip-country-lite-2026-10.csv.gz",
            expect.anything(),
        );
        expect(parse).toHaveBeenCalledWith(csv);
        expect(upsert.mock.calls[0][0].create).toMatchObject({
            id: "dbip-country-lite",
            month: "2026-10",
            sha256: createHash("sha256").update(gzipped).digest("hex"),
            rangeCount: 3,
        });
        findUnique.mockResolvedValueOnce({ month: "2026-10" });
        await expect(ipCountryService.refresh(new Date("2026-10-24T00:00:00Z"))).resolves.toBe(false);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("falls back to last month's file, and keeps the stored one when downloads fail", async () => {
        findUnique.mockResolvedValueOnce(null);
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(new Response("not yet", { status: 404 }))
            .mockResolvedValueOnce(new Response(new Uint8Array(gzipped)));
        vi.stubGlobal("fetch", fetch);
        await expect(ipCountryService.refresh(new Date("2026-11-01T00:00:00Z"))).resolves.toBe(true);
        expect(fetch).toHaveBeenLastCalledWith(
            "https://download.db-ip.com/free/dbip-country-lite-2026-10.csv.gz",
            expect.anything(),
        );
        expect(upsert.mock.calls[0][0].create.month).toBe("2026-10");

        findUnique.mockResolvedValueOnce({ month: "2026-10" });
        const broken = vi.fn().mockResolvedValue(new Response(new Uint8Array(gzipSync("garbage"))));
        vi.stubGlobal("fetch", broken);
        await expect(ipCountryService.refresh(new Date("2026-11-02T00:00:00Z"))).resolves.toBe(false);
        expect(broken).toHaveBeenCalledTimes(1);
        expect(parse).toHaveBeenLastCalledWith("garbage");
        expect(upsert).toHaveBeenCalledTimes(1);
    });

    it("fails when nothing was ever stored and no file downloads", async () => {
        findUnique.mockResolvedValueOnce(null);
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
        await expect(ipCountryService.refresh(new Date("2026-10-23T00:00:00Z"))).rejects.toThrow(/offline/);
    });

    it("refuses a file larger than any DB-IP publishes", async () => {
        findUnique.mockResolvedValueOnce(null);
        const response = new Response("x", { headers: { "content-length": String(65 * 1024 * 1024) } });
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
        await expect(ipCountryService.refresh(new Date("2026-10-23T00:00:00Z"))).rejects.toThrow(/larger/);
    });
});

it("parses the stored file once per checksum", async () => {
    const data = gzipped;
    const stored = (sha256: string) =>
        findUnique.mockImplementation(async ({ select }: { select: Record<string, boolean> }) =>
            select.data ? { data, month: "2026-10", sha256 } : { sha256, month: "2026-10" },
        );
    stored("sha-1");
    const first = await ipCountryService.ranges();
    const second = await ipCountryService.ranges();
    expect(first).toEqual({ sha256: "sha-1", month: "2026-10", countries });
    expect(second).toBe(first);
    expect(parse).toHaveBeenCalledTimes(1);
    stored("sha-2");
    await expect(ipCountryService.ranges()).resolves.toMatchObject({ sha256: "sha-2" });
    expect(parse).toHaveBeenCalledTimes(2);
    expect(await ipCountryService.currentMonth()).toBe("2026-10");
    findUnique.mockReset().mockResolvedValue(null);
    await expect(ipCountryService.ranges()).resolves.toBeUndefined();
    await expect(ipCountryService.currentMonth()).resolves.toBeNull();
});

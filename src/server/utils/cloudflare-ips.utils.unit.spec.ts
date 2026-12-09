import { isCloudflareAddress } from "./cloudflare-ips.utils";

const cache = globalThis as { fastployCloudflareRanges?: unknown };
const DAY_MS = 24 * 60 * 60_000;

function respond(body: unknown, ok = true) {
    return vi.fn(async () => ({ ok, json: async () => body }) as Response);
}

const live = {
    success: true,
    // A range without a prefix length is ignored.
    result: { ipv4_cidrs: ["198.51.100.0/24", "192.0.2.1"], ipv6_cidrs: ["2001:db8::/32"] },
};

beforeEach(() => {
    delete cache.fastployCloudflareRanges;
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it("checks addresses against Cloudflare's live list, fetched once a day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetch = respond(live);
    vi.stubGlobal("fetch", fetch);

    expect(await isCloudflareAddress("198.51.100.7")).toBe(true);
    expect(await isCloudflareAddress("2001:db8::1")).toBe(true);
    expect(await isCloudflareAddress("192.0.2.1")).toBe(false);
    // The built-in ranges no longer apply once the live list is in.
    expect(await isCloudflareAddress("104.16.5.7")).toBe(false);
    expect(await isCloudflareAddress("not an address")).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("https://api.cloudflare.com/client/v4/ips", expect.anything());

    vi.advanceTimersByTime(DAY_MS);
    vi.stubGlobal("fetch", respond({ success: true, result: { ipv4_cidrs: ["203.0.113.0/24"] } }));
    expect(await isCloudflareAddress("203.0.113.9")).toBe(true);
    expect(await isCloudflareAddress("2001:db8::1")).toBe(false);
});

it("keeps the list it has when a refresh fails, and uses the built-in ranges without one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", respond(live));
    expect(await isCloudflareAddress("198.51.100.7")).toBe(true);

    vi.advanceTimersByTime(DAY_MS);
    vi.stubGlobal("fetch", respond(live, false));
    expect(await isCloudflareAddress("198.51.100.7")).toBe(true);

    delete cache.fastployCloudflareRanges;
    vi.stubGlobal("fetch", respond({ success: false, result: live.result }));
    expect(await isCloudflareAddress("104.16.5.7")).toBe(true);
    expect(await isCloudflareAddress("2606:4700::6810:84e5")).toBe(true);
    expect(await isCloudflareAddress("198.51.100.7")).toBe(false);
});

it("treats an empty list, an answer without one, or no answer as missing", async () => {
    for (const fetch of [
        respond({ success: true, result: { ipv4_cidrs: [] } }),
        respond({ success: true }),
        vi.fn(async () => {
            throw new TypeError("fetch failed");
        }),
    ]) {
        delete cache.fastployCloudflareRanges;
        vi.stubGlobal("fetch", fetch);
        expect(await isCloudflareAddress("104.16.5.7")).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);
    }
});

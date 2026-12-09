import { cloudflareOnlyImpact, isAddressBlocked, normalizeBlockedAddress } from "./traffic-blocking.utils";

describe("normalizeBlockedAddress", () => {
    it.each([
        ["203.0.113.7", "203.0.113.7"],
        ["203.0.113.7/32", "203.0.113.7"],
        [" 198.51.100.77/24 ", "198.51.100.0/24"],
        ["198.51.100.130/25", "198.51.100.128/25"],
        ["2001:DB8:0:0::1", "2001:db8::1"],
        ["2001:db8::1/128", "2001:db8::1"],
        ["2001:db8:abcd:12ff::1/52", "2001:db8:abcd:1000::/52"],
        ["2a00:1450:4001:80b::200e/48", "2a00:1450:4001::/48"],
        ["8.0.0.1/8", "8.0.0.0/8"],
    ])("writes %s as %s", (input, address) => {
        expect(normalizeBlockedAddress(input)).toEqual({ address });
    });

    it.each([
        ["not an address", "Enter an IP address"],
        ["203.0.113.7/33", "not valid"],
        ["203.0.113.7/abc", "not valid"],
        ["11.0.0.0/7", "at most /8"],
        ["2001:db8::/15", "at most /16"],
        ["10.1.2.3", "never blocked"],
        ["192.168.0.0/16", "never blocked"],
        ["100.100.1.1", "never blocked"],
        ["127.0.0.1", "never blocked"],
        ["fd00::1", "never blocked"],
        ["fe80::1", "never blocked"],
        ["::1", "never blocked"],
    ])("refuses %s", (input, message) => {
        expect(normalizeBlockedAddress(input)).toEqual({ error: expect.stringContaining(message) });
    });
});

it("finds an address inside blocked ones", () => {
    const blocked = ["198.51.100.0/24", "2001:db8::/48", "203.0.113.9"];
    expect(isAddressBlocked("198.51.100.200", blocked)).toBe(true);
    expect(isAddressBlocked("2001:db8::abcd", blocked)).toBe(true);
    expect(isAddressBlocked("203.0.113.9", blocked)).toBe(true);
    expect(isAddressBlocked("203.0.113.10", blocked)).toBe(false);
    expect(isAddressBlocked(null, blocked)).toBe(false);
    expect(isAddressBlocked("unknown", blocked)).toBe(false);
});

it("lists what only accepting Cloudflare would cut off", () => {
    const appDomain = (hostname: string, domainId: string | null, cloudflareProxied = false, environment = "e1") => ({
        hostname,
        domainId,
        cloudflareProxied,
        environmentId: environment,
        environmentType: environment.startsWith("pr") ? "PREVIEW" : "PRODUCTION",
    });
    expect(
        cloudflareOnlyImpact([
            appDomain("web.acme.fastploy.app", null),
            appDomain("web.acme.fastploy.app", null),
            appDomain("pr-12.acme.fastploy.app", null, false, "pr-12"),
            appDomain("shop.example.com", "d1", true),
            appDomain("api.example.com", "d1", false),
        ]),
    ).toEqual({
        generatedDomains: ["pr-12.acme.fastploy.app", "web.acme.fastploy.app"],
        unproxiedHostnames: ["api.example.com"],
        environmentPreviews: 1,
    });
});

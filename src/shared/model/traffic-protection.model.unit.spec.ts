import {
    allowedAddressesZodModel,
    DEFAULT_TRAFFIC_SETTINGS,
    MAX_ALLOWED_ADDRESSES,
    normalizeAllowedAddress,
    RATE_LIMIT_PRESETS,
    trafficSettingsZodModel,
    visitorLimit,
} from "./traffic-protection.model";

describe("normalizeAllowedAddress", () => {
    it.each([
        ["203.0.113.7", "203.0.113.7"],
        [" 203.0.113.7/32 ", "203.0.113.7"],
        ["198.51.100.0/24", "198.51.100.0/24"],
        ["0.0.0.0/0", "0.0.0.0/0"],
        ["2001:DB8:0:0::1", "2001:db8::1"],
        ["2001:db8::1/128", "2001:db8::1"],
        ["2001:db8::/32", "2001:db8::/32"],
        ["::ffff:192.0.2.1", "192.0.2.1"],
        ["::ffff:c000:201", "192.0.2.1"],
        ["::ffff:192.0.2.0/120", "192.0.2.0/24"],
    ])("writes %s as %s", (input, expected) => {
        expect(normalizeAllowedAddress(input)).toBe(expected);
    });

    it.each([
        "",
        "example.com",
        "256.1.1.1",
        "01.2.3.4",
        "203.0.113.7/33",
        "203.0.113.7/24/1",
        "2001:db8::/129",
        "2001:zz8::1",
        "::ffff:192.0.2.0/64",
    ])("refuses %j", (input) => {
        expect(normalizeAllowedAddress(input)).toBeUndefined();
    });
});

describe("allowedAddressesZodModel", () => {
    it("drops blank entries and duplicates written in other forms", () => {
        expect(allowedAddressesZodModel.parse(["203.0.113.7", "", " ", "::ffff:203.0.113.7", "2001:db8::1"])).toEqual([
            "203.0.113.7",
            "2001:db8::1",
        ]);
    });

    it("names every entry that is not an address", () => {
        const result = allowedAddressesZodModel.safeParse(["office", "203.0.113.7", "10.0.0.0/40"]);
        expect(result.success).toBe(false);
        expect(result.error?.issues.map(({ message }) => message)).toEqual([
            expect.stringMatching(/^office is not an IPv4 or IPv6 address/),
            expect.stringMatching(/^10\.0\.0\.0\/40 is not/),
        ]);
    });

    it("takes up to the limit", () => {
        const many = Array.from({ length: MAX_ALLOWED_ADDRESSES + 1 }, (_, index) => `10.0.0.${index}`);
        expect(allowedAddressesZodModel.safeParse(many.slice(1)).success).toBe(true);
        expect(allowedAddressesZodModel.safeParse(many).error?.issues[0].message).toBe(
            `List up to ${MAX_ALLOWED_ADDRESSES} addresses.`,
        );
    });
});

describe("visitorLimit", () => {
    it("is undefined while off, and for a custom limit without a rate", () => {
        expect(visitorLimit(DEFAULT_TRAFFIC_SETTINGS)).toBeUndefined();
        expect(visitorLimit({ ...DEFAULT_TRAFFIC_SETTINGS, rateLimit: "CUSTOM" })).toBeUndefined();
    });

    it("reads the presets", () => {
        expect(visitorLimit({ ...DEFAULT_TRAFFIC_SETTINGS, rateLimit: "NORMAL" })).toEqual(RATE_LIMIT_PRESETS.NORMAL);
        expect(visitorLimit({ ...DEFAULT_TRAFFIC_SETTINGS, rateLimit: "STRICT" })).toEqual(RATE_LIMIT_PRESETS.STRICT);
    });

    it("gives a custom limit a burst of its average and no cap on open requests unless set", () => {
        expect(
            visitorLimit({
                ...DEFAULT_TRAFFIC_SETTINGS,
                rateLimit: "CUSTOM",
                rateLimitAverage: 120,
                rateLimitPeriod: "MINUTE",
            }),
        ).toEqual({ average: 120, period: "MINUTE", burst: 120, concurrent: null });
        expect(
            visitorLimit({
                ...DEFAULT_TRAFFIC_SETTINGS,
                rateLimit: "CUSTOM",
                rateLimitAverage: 10,
                rateLimitPeriod: "anything",
                rateLimitBurst: 40,
                rateLimitConcurrent: 4,
            }),
        ).toEqual({ average: 10, period: "SECOND", burst: 40, concurrent: 4 });
    });
});

describe("trafficSettingsZodModel", () => {
    it("asks a custom rate limit for its rate", () => {
        const result = trafficSettingsZodModel.safeParse({ rateLimit: "CUSTOM", rateLimitAverage: null });
        expect(result.error?.issues).toEqual([
            expect.objectContaining({
                path: ["rateLimitAverage"],
                message: "Enter how many requests a visitor may send per second or minute.",
            }),
        ]);
        expect(trafficSettingsZodModel.safeParse({ rateLimit: "CUSTOM", rateLimitAverage: 5 }).success).toBe(true);
    });

    it("refuses unknown modes and sizes out of range", () => {
        expect(trafficSettingsZodModel.safeParse({ rateLimit: "FAST" }).success).toBe(false);
        expect(trafficSettingsZodModel.safeParse({ rateLimitConcurrent: 0 }).success).toBe(false);
        expect(trafficSettingsZodModel.parse({ rateLimitBurst: null })).toEqual({ rateLimitBurst: null });
    });
});

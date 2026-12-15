const mocks = vi.hoisted(() => ({
    proxiedZonesOf: vi.fn(),
    scopedToken: vi.fn(),
    graphql: vi.fn(),
}));
vi.mock("../domains/cloudflare-proxied.utils", () => ({ proxiedZonesOf: mocks.proxiedZonesOf }));
vi.mock("../connections/cloudflare-connection.service", async (importOriginal) => ({
    ...(await importOriginal()),
    default: { scopedToken: mocks.scopedToken },
}));
vi.mock("../adapters/cloudflare-api.adapter", async (importOriginal) => ({
    ...(await importOriginal()),
    default: { graphql: mocks.graphql },
}));

import { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import { CloudflareScopeMissingError } from "../connections/cloudflare-connection.service";
import cloudflareTrafficService from "./cloudflare-traffic.service";

const HOUR = 3_600_000;
const zones = (answer: unknown) => ({ viewer: { zones: [answer] } });

type Bucket = { count: number; dimensions: { at: string } };

/** Cloudflare's answers by query: its plan's limits, all and cached requests by time, and by security action. */
function cloudflare({
    spanSeconds,
    total,
    cached = [],
    security,
}: {
    spanSeconds?: number;
    total: Bucket[];
    cached?: Bucket[];
    security?: { count: number; dimensions: { securityAction: string } }[] | Error;
}) {
    mocks.graphql.mockImplementation(async (_token: string, query: string) => {
        if (query.includes("settings")) {
            if (spanSeconds === undefined) throw new Error("no settings");
            return zones({
                settings: { httpRequestsAdaptiveGroups: { maxDuration: spanSeconds, notOlderThan: 2_678_400 } },
            });
        }
        if (query.includes("securityAction")) {
            if (security instanceof Error) throw security;
            return zones({ groups: security ?? [] });
        }
        return zones({ total, cached });
    });
}

describe("CloudflareTrafficService", () => {
    let now = Date.parse("2026-12-15T12:00:00Z");
    beforeEach(() => {
        vi.clearAllMocks();
        // Each test reads at another time, so no answer or limit it remembers from another test applies.
        now += 10 * HOUR;
        mocks.scopedToken.mockResolvedValue("token");
    });

    it("says there is nothing to show for an App without proxied hostnames, without asking Cloudflare", async () => {
        mocks.proxiedZonesOf.mockResolvedValueOnce([]);
        await expect(cloudflareTrafficService.forApp("app-1", "24h", now)).resolves.toEqual({ state: "none" });
        expect(mocks.scopedToken).not.toHaveBeenCalled();
    });

    it("adds up requests, cached requests and blocked ones over every zone, within each zone's plan", async () => {
        mocks.proxiedZonesOf.mockResolvedValue([
            { connectionId: "c1", zoneId: "z1", hostnames: ["www.shop.test"] },
            { connectionId: "c1", zoneId: "z2", hostnames: ["blog.test"] },
        ]);
        const at = new Date(now - HOUR).toISOString();
        cloudflare({
            spanSeconds: 86_400,
            total: [{ count: 16, dimensions: { at } }],
            cached: [{ count: 11, dimensions: { at } }],
            security: [
                { count: 3, dimensions: { securityAction: "block" } },
                { count: 2, dimensions: { securityAction: "managedChallenge" } },
                { count: 4, dimensions: { securityAction: "challengeSolved" } },
                { count: 50, dimensions: { securityAction: "unknown" } },
            ],
        });
        const traffic = await cloudflareTrafficService.forApp("app-1", "7d", now);
        expect(traffic).toEqual({
            state: "ready",
            hostnames: ["blog.test", "www.shop.test"],
            // The Free plan's day, not the week asked for, a minute short of its edge.
            from: now - 24 * HOUR + 60_000,
            requests: 32,
            cachedRequests: 22,
            mitigatedRequests: 10,
            points: [{ at: Date.parse(at), requests: 32, cachedRequests: 22 }],
        });
        expect(mocks.scopedToken).toHaveBeenCalledWith("c1", "analytics.read");
        const traffic7d = mocks.graphql.mock.calls.find(([, query]) => String(query).includes("cached:"));
        expect(traffic7d?.[1]).toContain("at: datetimeHour");
        expect(traffic7d?.[1]).toContain("orderBy: [datetimeHour_ASC]");
        const filter = {
            datetime_geq: new Date(now - 24 * HOUR + 60_000).toISOString(),
            datetime_lt: new Date(now).toISOString(),
            clientRequestHTTPHost_in: ["www.shop.test"],
            requestSource: "eyeball",
        };
        expect(traffic7d?.[2]).toEqual({
            zoneTag: "z1",
            filter,
            cached: { ...filter, cacheStatus_in: ["hit", "stale", "updating", "revalidated"] },
        });

        // Read again within a minute, the answer is the one already read.
        const calls = mocks.graphql.mock.calls.length;
        await expect(cloudflareTrafficService.forApp("app-1", "7d", now + 30_000)).resolves.toEqual(traffic);
        expect(mocks.graphql).toHaveBeenCalledTimes(calls);
    });

    it("reads the whole range when the plan's limits are unknown, and leaves out blocked requests it cannot read", async () => {
        mocks.proxiedZonesOf.mockResolvedValue([{ connectionId: "c1", zoneId: "z9", hostnames: ["shop.test"] }]);
        cloudflare({ total: [], security: new Error("unknown field securityAction") });
        await expect(cloudflareTrafficService.forApp("app-1", "1h", now)).resolves.toEqual({
            state: "ready",
            hostnames: ["shop.test"],
            from: now - HOUR,
            requests: 0,
            cachedRequests: 0,
            mitigatedRequests: null,
            points: [],
        });
        // Limits Cloudflare would not give are asked for again at the next read.
        const limitsAsked = () => mocks.graphql.mock.calls.filter(([, query]) => String(query).includes("settings"));
        expect(limitsAsked()).toHaveLength(1);
        await cloudflareTrafficService.forApp("app-1", "6h", now);
        expect(limitsAsked()).toHaveLength(2);
    });

    it("adds 30 days of hourly buckets up into the six hours the other Monitoring charts show", async () => {
        mocks.proxiedZonesOf.mockResolvedValue([{ connectionId: "c1", zoneId: "z30", hostnames: ["shop.test"] }]);
        const sixHours = Math.floor((now - 3 * 24 * HOUR) / (6 * HOUR)) * 6 * HOUR;
        const hour = (offset: number) => new Date(sixHours + offset * HOUR).toISOString();
        cloudflare({
            spanSeconds: 2_678_400,
            total: [
                { count: 4, dimensions: { at: hour(0) } },
                { count: 6, dimensions: { at: hour(5) } },
                { count: 1, dimensions: { at: hour(6) } },
            ],
            cached: [{ count: 3, dimensions: { at: hour(5) } }],
        });
        const traffic = await cloudflareTrafficService.forApp("app-1", "30d", now);
        expect(traffic.state === "ready" && traffic.points).toEqual([
            { at: sixHours, requests: 10, cachedRequests: 3 },
            { at: sixHours + 6 * HOUR, requests: 1, cachedRequests: 0 },
        ]);
    });

    it("asks to reconnect without Analytics Read, and shows Cloudflare's refusal otherwise", async () => {
        mocks.proxiedZonesOf.mockResolvedValue([{ connectionId: "c1", zoneId: "z1", hostnames: ["shop.test"] }]);
        mocks.scopedToken.mockRejectedValueOnce(new CloudflareScopeMissingError("analytics.read"));
        await expect(cloudflareTrafficService.forApp("app-2", "6h", now)).resolves.toEqual({
            state: "reconnect",
            message: "Reconnect Cloudflare to allow showing traffic analytics.",
        });
        mocks.graphql.mockRejectedValue(new CloudflareApiError(200, undefined, "zone not authorized"));
        // Only traffic is kept: right after a reconnect, the next read asks Cloudflare again.
        await expect(cloudflareTrafficService.forApp("app-2", "6h", now)).resolves.toEqual({
            state: "error",
            message:
                "Cloudflare's analytics could not be read. Cloudflare request failed (HTTP 200): zone not authorized",
        });
        cloudflare({ spanSeconds: 86_400, total: [] });
        await expect(cloudflareTrafficService.forApp("app-2", "6h", now)).resolves.toMatchObject({ state: "ready" });
    });
});

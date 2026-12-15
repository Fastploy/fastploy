const mocks = vi.hoisted(() => ({
    proxiedZonesOf: vi.fn(),
    scopedToken: vi.fn(),
    purgeHosts: vi.fn(),
    dlog: vi.fn(),
    rolloutCount: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({ default: { client: { rollout: { count: mocks.rolloutCount } } } }));
vi.mock("./cloudflare-proxied.utils", () => ({ proxiedZonesOf: mocks.proxiedZonesOf }));
vi.mock("../connections/cloudflare-connection.service", async (importOriginal) => ({
    ...(await importOriginal()),
    default: { scopedToken: mocks.scopedToken },
}));
vi.mock("../adapters/cloudflare-api.adapter", async (importOriginal) => ({
    ...(await importOriginal()),
    default: { purgeHosts: mocks.purgeHosts },
}));
vi.mock("../deployments/deployment-logs.service", () => ({ dlog: mocks.dlog }));

import { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import { CloudflareScopeMissingError } from "../connections/cloudflare-connection.service";
import cloudflareCacheService from "./cloudflare-cache.service";

describe("CloudflareCacheService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.scopedToken.mockImplementation(async (connectionId: string) => `token-${connectionId}`);
        mocks.purgeHosts.mockResolvedValue(undefined);
    });

    it("purges nothing for an App without proxied hostnames", async () => {
        mocks.proxiedZonesOf.mockResolvedValueOnce([]);
        await cloudflareCacheService.purgeApp("app-1", "deployment-1");
        expect(mocks.purgeHosts).not.toHaveBeenCalled();
        expect(mocks.dlog).not.toHaveBeenCalled();
    });

    it("purges each zone's hostnames, at most 100 a request, and logs the outcome", async () => {
        const many = Array.from({ length: 150 }, (_, index) => `h${index}.shop.test`);
        mocks.proxiedZonesOf.mockResolvedValueOnce([
            { connectionId: "c1", zoneId: "z1", hostnames: many },
            { connectionId: "c2", zoneId: "z2", hostnames: ["blog.test"] },
        ]);
        await cloudflareCacheService.purgeApp("app-1", "deployment-1");
        expect(mocks.scopedToken).toHaveBeenCalledWith("c1", "cache.purge");
        expect(mocks.purgeHosts.mock.calls).toEqual([
            ["token-c1", "z1", many.slice(0, 100)],
            ["token-c1", "z1", many.slice(100)],
            ["token-c2", "z2", ["blog.test"]],
        ]);
        expect(mocks.dlog).toHaveBeenLastCalledWith("deployment-1", "Purged Cloudflare's cache for blog.test.");
    });

    it("logs why a zone was not purged and goes on with the next one, silent on a connection without the scope", async () => {
        mocks.proxiedZonesOf.mockResolvedValueOnce([
            { connectionId: "c1", zoneId: "z1", hostnames: ["shop.test"] },
            { connectionId: "c2", zoneId: "z2", hostnames: ["blog.test"] },
            { connectionId: "c3", zoneId: "z3", hostnames: ["docs.test"] },
        ]);
        mocks.scopedToken.mockRejectedValueOnce(new CloudflareScopeMissingError("cache.purge"));
        mocks.purgeHosts.mockRejectedValueOnce(new CloudflareApiError(429, 1134, "Rate limited"));
        await cloudflareCacheService.purgeApp("app-1", "deployment-1");
        expect(mocks.dlog.mock.calls).toEqual([
            [
                "deployment-1",
                "[WARN] Cloudflare's cache for blog.test was not purged: Cloudflare request failed (HTTP 429, code 1134): Rate limited",
            ],
            ["deployment-1", "Purged Cloudflare's cache for docs.test."],
        ]);
    });

    it("says how many hostnames were purged when a later batch fails", async () => {
        const many = Array.from({ length: 101 }, (_, index) => `h${index}.shop.test`);
        mocks.proxiedZonesOf.mockResolvedValueOnce([{ connectionId: "c1", zoneId: "z1", hostnames: many }]);
        mocks.purgeHosts
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new CloudflareApiError(429, 1134, undefined));
        await cloudflareCacheService.purgeApp("app-1", "deployment-1");
        expect(mocks.dlog).toHaveBeenCalledExactlyOnceWith(
            "deployment-1",
            "[WARN] Cloudflare's cache was purged for 100 of 101 hostnames, not for h100.shop.test: Cloudflare request failed (HTTP 429, code 1134)",
        );
    });

    it("purges after a Deployment's first rollout, not after a start or restart of it", async () => {
        mocks.proxiedZonesOf.mockResolvedValue([{ connectionId: "c1", zoneId: "z1", hostnames: ["shop.test"] }]);
        mocks.rolloutCount.mockResolvedValueOnce(1);
        await cloudflareCacheService.afterRollout({ id: "r2", appId: "app-1", deploymentId: "deployment-1" });
        expect(mocks.rolloutCount).toHaveBeenCalledWith({ where: { deploymentId: "deployment-1", id: { not: "r2" } } });
        expect(mocks.purgeHosts).not.toHaveBeenCalled();

        mocks.rolloutCount.mockResolvedValueOnce(0);
        await cloudflareCacheService.afterRollout({ id: "r1", appId: "app-1", deploymentId: "deployment-1" });
        expect(mocks.purgeHosts).toHaveBeenCalledExactlyOnceWith("token-c1", "z1", ["shop.test"]);
    });
});

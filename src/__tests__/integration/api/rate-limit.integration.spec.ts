import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import { mapError } from "@/api/problem";
import { pruneRateLimitBuckets, takeSharedBucket } from "@/server/utils/rate-limit-bucket.utils";
import { assertRegistrationRateLimit, REGISTRATIONS_PER_MINUTE } from "@/server/utils/registration-rate-limit.utils";
import { TooManyRequestsException } from "@/shared/model/service.exception.model";

const from = (address: string) => ({ headers: new Headers({ "x-real-ip": address }) });

describe("rate limit buckets in PostgreSQL", () => {
    const ctx = createPrismaTestContext("rate-limit");

    it("counts every call in the window, for every API instance alike, and starts again once it ends", async () => {
        const buckets = await Promise.all(Array.from({ length: 5 }, () => takeSharedBucket("probe:1", 60)));
        expect(buckets.map(({ count }) => count).sort()).toEqual([1, 2, 3, 4, 5]);
        // One window for all of them, ending a minute after the first call.
        expect(new Set(buckets.map(({ resetAt }) => resetAt.getTime())).size).toBe(1);
        expect(buckets[0]?.resetAt.getTime()).toBeGreaterThan(Date.now() + 55_000);

        await ctx.getDataAccess().client.rateLimitBucket.update({
            where: { key: "probe:1" },
            data: { resetAt: new Date(Date.now() - 1_000) },
        });
        expect(await takeSharedBucket("probe:1", 60)).toMatchObject({ count: 1 });
    });

    it("prunes the buckets whose windows ended, and keeps the others", async () => {
        const db = ctx.getDataAccess().client;
        await takeSharedBucket("probe:ended", 60);
        await takeSharedBucket("probe:live", 60);
        await db.rateLimitBucket.update({ where: { key: "probe:ended" }, data: { resetAt: new Date(Date.now() - 1) } });

        expect(await pruneRateLimitBuckets()).toBeGreaterThanOrEqual(1);
        const left = await db.rateLimitBucket.findMany({ where: { key: { startsWith: "probe:" } } });
        expect(left.map(({ key }) => key)).toContain("probe:live");
        expect(left.map(({ key }) => key)).not.toContain("probe:ended");
    });

    it("refuses the 6th registration from one address in a minute with 429, and no other address's", async () => {
        expect(REGISTRATIONS_PER_MINUTE).toBe(5);
        for (let attempt = 1; attempt <= 5; attempt += 1) await assertRegistrationRateLimit(from("203.0.113.7"));
        const refused = await assertRegistrationRateLimit(from("203.0.113.7")).catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(TooManyRequestsException);
        const answer = mapError(refused);
        expect(answer.status).toBe(429);
        expect(Number(answer.headers.get("retry-after"))).toBeGreaterThan(0);
        await expect(assertRegistrationRateLimit(from("203.0.113.8"))).resolves.toBeUndefined();
    });

    it("keeps scopes apart, each with its own limit", async () => {
        for (let attempt = 1; attempt <= 30; attempt += 1)
            await assertRegistrationRateLimit(from("203.0.113.9"), "cli-device-token", 30);
        await expect(assertRegistrationRateLimit(from("203.0.113.9"), "cli-device-token", 30)).rejects.toThrow(
            "Too many attempts. Try again in one minute.",
        );
        await expect(assertRegistrationRateLimit(from("203.0.113.9"))).resolves.toBeUndefined();
    });
});

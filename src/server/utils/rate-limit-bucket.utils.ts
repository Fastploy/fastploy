import dataAccess from "@/server/adapters/db.client";

type Bucket = { count: number; resetAt: Date };

/** The bucket lives in PostgreSQL, so every API instance counts the same calls; one whose window ended starts again. */
export async function takeSharedBucket(key: string, windowSeconds: number): Promise<Bucket> {
    const [bucket] = await dataAccess.client.$queryRaw<Bucket[]>`
        INSERT INTO "rate_limit_bucket" ("key", "count", "resetAt")
        VALUES (${key}, 1, now() + make_interval(secs => ${windowSeconds}))
        ON CONFLICT ("key") DO UPDATE SET
            "count" = CASE WHEN "rate_limit_bucket"."resetAt" <= now() THEN 1 ELSE "rate_limit_bucket"."count" + 1 END,
            "resetAt" = CASE
                WHEN "rate_limit_bucket"."resetAt" <= now() THEN EXCLUDED."resetAt"
                ELSE "rate_limit_bucket"."resetAt"
            END
        RETURNING "count", "resetAt"`;
    return {
        count: Number(bucket?.count ?? 0),
        resetAt: bucket?.resetAt ?? new Date(Date.now() + windowSeconds * 1000),
    };
}

/** Run hourly. */
export async function pruneRateLimitBuckets(): Promise<number> {
    const { count } = await dataAccess.client.rateLimitBucket.deleteMany({ where: { resetAt: { lt: new Date() } } });
    return count;
}

/** At least one, as `Retry-After` says them. */
export function retryAfterSeconds(resetAt: Date | number) {
    return Math.max(1, Math.ceil((Number(resetAt) - Date.now()) / 1000));
}

import { clientAddress, rateLimitAddress } from "@/server/utils/client-address.utils";
import { retryAfterSeconds, takeSharedBucket } from "@/server/utils/rate-limit-bucket.utils";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import type { Contract, RateLimit } from "@/shared/api/contract";
import { problem } from "./problem";

/** Counted per route, so a page that loads many reads at once never runs out. Routes the CLI polls declare more. */
const IDENTITY_DEFAULT: RateLimit = { key: "identity", max: 120, windowSeconds: 60 };

/** What one identity may send across every route together, so polling many routes at once cannot add up without end. */
const IDENTITY_CEILING = { max: 1_200, windowSeconds: 60 };

type Window = { count: number; resetAt: number };

/**
 * In this process's memory, like Better Auth's own rate limit: enough while one API instance runs. Routes anyone may
 * call use PostgreSQL instead.
 */
const windows = new Map<string, Window>();

function takeLocalBucket(key: string, windowSeconds: number, now = Date.now()): Window {
    const current = windows.get(key);
    if (current && current.resetAt > now) {
        current.count += 1;
        return current;
    }
    if (windows.size > 10_000) for (const [stale, window] of windows) if (window.resetAt <= now) windows.delete(stale);
    const started = { count: 1, resetAt: now + windowSeconds * 1000 };
    windows.set(key, started);
    return started;
}

/**
 * One shared value when the contract would refuse the parameter, so made-up values cannot fill the table with buckets.
 */
function paramOf(contract: Contract, limit: RateLimit, params: Record<string, string>) {
    const name = limit.param ?? "";
    const valid = contract.params?.shape[name]?.safeParse(params[name]).success ?? false;
    return valid ? (params[name] ?? "") : "invalid";
}

function bucketKey(
    contract: Contract,
    limit: RateLimit,
    request: Request,
    params: Record<string, string>,
    who?: string,
) {
    const route = `${contract.method} ${contract.surface}${contract.path}`;
    if (limit.key === "identity") return `${route}:${who ?? ""}`;
    const address = rateLimitAddress(clientAddress(request));
    return limit.key === "ip+param" ? `${route}:${address}:${paramOf(contract, limit, params)}` : `${route}:${address}`;
}

function tooMany(resetAt: Date | number) {
    const response = problem(429, "Too Many Requests", "Too many attempts. Try again in one minute.", {
        code: "rate_limited",
    });
    response.headers.set("retry-after", String(retryAfterSeconds(resetAt)));
    return response;
}

export async function publicRateLimit(request: Request, contract: Contract, params: Record<string, string>) {
    const limit = contract.rateLimit;
    if (contract.access.kind !== "public" || !limit) return undefined;
    const { count, resetAt } = await takeSharedBucket(bucketKey(contract, limit, request, params), limit.windowSeconds);
    return count > limit.max ? tooMany(resetAt) : undefined;
}

function whoIs(identity: RequesterIdentity) {
    return identity.type === "apiKey" ? `key:${identity.keyId}` : `session:${identity.session.userId}`;
}

/** Call it only for requests the pipeline admits, so refused ones never use up the limit. */
export function identityRateLimit(
    request: Request,
    contract: Contract,
    params: Record<string, string>,
    identity: RequesterIdentity,
) {
    const limit = contract.rateLimit ?? IDENTITY_DEFAULT;
    const who = whoIs(identity);
    const route = takeLocalBucket(bucketKey(contract, limit, request, params, who), limit.windowSeconds);
    if (route.count > limit.max) return tooMany(route.resetAt);
    const all = takeLocalBucket(`all:${who}`, IDENTITY_CEILING.windowSeconds);
    return all.count > IDENTITY_CEILING.max ? tooMany(all.resetAt) : undefined;
}

export function resetLocalBuckets() {
    windows.clear();
}

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import { Pool } from "pg";
import { CatchUtils } from "@/shared/utils/catch.utils";
import dataAccess from "../adapters/db.client";
import { LockLostError } from "./pg-lock.utils";

/** How long a lease lasts unless its holder renews it; a holder that died frees its work after this. */
const TTL_MS = 30_000;
const WAIT_MS = 10 * 60_000;
/** The first and the longest pause between two tries to take a held lease. */
const FIRST_RETRY_MS = 50;
const MAX_RETRY_MS = 1_000;
/** Each statement is one round trip and holds nothing afterwards, so two serve every lease of a process. */
export const LEASE_CONNECTIONS = 2;

/** Writes commit only while the lease holds. */
export type Lease = {
    /** It expired, or another holder took it over. */
    signal: AbortSignal;
    /**
     * First locks the lease's row and checks it still holds, so a holder that lost the lease never writes after the
     * next one took over. Throws a `LockLostError` otherwise.
     */
    fenced<T>(write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
};

type LeaseOptions = { ttlMs?: number; waitMs?: number };

let pool: Pool | undefined;

function leasePool(): Pool {
    pool ??= new Pool({
        connectionString: process.env.DATABASE_URL,
        keepAlive: true,
        max: LEASE_CONNECTIONS,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 30_000,
        // Names the connections in pg_stat_activity, as the advisory locks' are.
        application_name: "fastploy-lease",
    }).on("error", (error) => console.warn("[Locks] An idle lease connection broke.", error));
    return pool;
}

/** Says whose expired lease it took over. */
async function take(key: string, owner: string, ttlMs: number) {
    const { rows } = await leasePool().query<{ previousOwner: string | null }>(
        `WITH previous AS (SELECT "owner" FROM "Lease" WHERE "key" = $1)
        INSERT INTO "Lease" ("key", "owner", "expiresAt") VALUES ($1, $2, now() + $3::integer * interval '1 millisecond')
        ON CONFLICT ("key") DO UPDATE SET "owner" = EXCLUDED."owner", "expiresAt" = EXCLUDED."expiresAt"
            WHERE "Lease"."expiresAt" <= now()
        RETURNING (SELECT "owner" FROM previous) AS "previousOwner"`,
        [key, owner, ttlMs],
    );
    const [taken] = rows;
    if (taken?.previousOwner) console.warn(`[Locks] Took over the lease ${key}, which its holder let expire.`);
    return taken !== undefined;
}

/** Aborts the returned signal once it is lost or cannot be renewed in time. */
function keep(key: string, owner: string, ttlMs: number) {
    const lost = new AbortController();
    let heldUntil = Date.now() + ttlMs;
    const renew = async () => {
        try {
            // An expired lease is lost even before anyone takes it over: its holder's writes stop being fenced in.
            const { rowCount } = await leasePool().query(
                `UPDATE "Lease" SET "expiresAt" = now() + $3::integer * interval '1 millisecond'
                WHERE "key" = $1 AND "owner" = $2 AND "expiresAt" > now()`,
                [key, owner, ttlMs],
            );
            if (rowCount === 0) return lost.abort(new Error(`The lease ${key} expired before it was renewed.`));
            heldUntil = Date.now() + ttlMs;
        } catch (error) {
            // Renewed again on the next turn; once it would have expired meanwhile, it counts as lost.
            if (Date.now() >= heldUntil) lost.abort(error);
        }
    };
    const timer = setInterval(() => {
        if (!lost.signal.aborted) CatchUtils.detach(renew(), `[Locks] Renewing the lease ${key}`);
    }, ttlMs / 3);
    timer.unref?.();
    return { signal: lost.signal, stop: () => clearInterval(timer) };
}

function fencedBy(key: string, owner: string): Lease["fenced"] {
    return (write) =>
        dataAccess.client.$transaction(async (tx) => {
            const held = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Lease"
                WHERE "key" = ${key} AND "owner" = ${owner} AND "expiresAt" > now() FOR UPDATE`;
            if (held.length === 0) throw new LockLostError(key);
            return write(tx);
        });
}

/** A lease lost meanwhile fails the work. */
async function hold<T>(key: string, owner: string, ttlMs: number, work: (lease: Lease) => Promise<T>) {
    const kept = keep(key, owner, ttlMs);
    try {
        const value = await work({ signal: kept.signal, fenced: fencedBy(key, owner) });
        if (kept.signal.aborted) throw new LockLostError(key, kept.signal.reason);
        return value;
    } finally {
        kept.stop();
        // A lease that cannot be given up expires on its own.
        await leasePool()
            .query(`DELETE FROM "Lease" WHERE "key" = $1 AND "owner" = $2`, [key, owner])
            .catch((error: unknown) => console.warn(`[Locks] The lease ${key} was not given up; it expires.`, error));
    }
}

/**
 * No transaction or connection is held while the work calls out of Fastploy, such as to an Agent or Cloudflare. The
 * holder renews every third of its 30 seconds; one that died frees it on expiry. `fenced` covers writes that must not
 * land after loss; a lost lease fails the work with a `LockLostError`. Waits for another holder up to 10 minutes.
 */
export async function withLease<T>(
    key: string,
    work: (lease: Lease) => Promise<T>,
    { ttlMs = TTL_MS, waitMs = WAIT_MS }: LeaseOptions = {},
): Promise<T> {
    const owner = randomUUID();
    const deadline = Date.now() + waitMs;
    for (let pause = FIRST_RETRY_MS; !(await take(key, owner, ttlMs)); pause = Math.min(pause * 2, MAX_RETRY_MS)) {
        if (Date.now() >= deadline) throw new Error(`The lease ${key} was not free within ${waitMs / 1000} s.`);
        await delay(pause);
    }
    return hold(key, owner, ttlMs, work);
}

/** Without waiting. */
export async function tryWithLease<T>(
    key: string,
    work: (lease: Lease) => Promise<T>,
    { ttlMs = TTL_MS }: Pick<LeaseOptions, "ttlMs"> = {},
): Promise<{ held: false } | { held: true; value: T }> {
    const owner = randomUUID();
    if (!(await take(key, owner, ttlMs))) return { held: false };
    return { held: true, value: await hold(key, owner, ttlMs, work) };
}

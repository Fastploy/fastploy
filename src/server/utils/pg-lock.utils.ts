import { AsyncLocalStorage } from "node:async_hooks";
import { Client, Pool, type PoolClient } from "pg";
import { withDeadline } from "./deadline.utils";
import { outsideLogContext } from "./log-context.utils";

/**
 * These are the many short locks, such as a build start's or a registry turn's. A nested lock or a session lock gets a
 * connection of its own past this cap, so holders never wait on each other for connections
 * (they nest at most two deep). Work that calls out of Fastploy while holding something holds a lease instead.
 */
export const MAX_LOCK_CONNECTIONS = 10;
const LOCK_CHECKOUT_MS = 60_000;
/** Rather than holding a connection for good. */
const LOCK_WAIT_MS = 30 * 60_000;
/** A connection that stopped answering loses its lock. */
const CHECK_MS = 5_000;
const CHECK_TIMEOUT_MS = 10_000;
const END_TIMEOUT_MS = 5_000;

/** Another process may have taken the lock meanwhile. */
export class LockLostError extends Error {
    override name = "LockLostError";
    constructor(key: string, cause?: unknown) {
        super(`The lock ${key} was lost while its work ran; another process may have run alongside it.`, { cause });
    }
}

let pool: Pool | undefined;

const logBroken = (error: Error) => console.warn("[Locks] A lock connection broke.", error);
/** Set inside a pooled lock's `work`, so a lock taken there is known to nest. */
const insideLock = new AsyncLocalStorage<boolean>();

const connectionSettings = () => ({
    connectionString: process.env.DATABASE_URL,
    keepAlive: true,
    lock_timeout: LOCK_WAIT_MS,
    // Names the connections in pg_stat_activity, where an operator finds who holds a lock.
    application_name: "fastploy-lock",
});

/**
 * Advisory locks on connections outside Prisma's pool: a waiting lock never starves the pool, and a process that dies
 * or loses the connection releases its locks with it. Keys are text hashed with `hashtextextended`; prefix each with
 * what it locks, such as `fastploy:restore:<id>`.
 */
function lockPool(): Pool {
    pool ??= new Pool({
        ...connectionSettings(),
        max: MAX_LOCK_CONNECTIONS,
        connectionTimeoutMillis: LOCK_CHECKOUT_MS,
        idleTimeoutMillis: 10_000,
    })
        .on("error", (error) => console.warn("[Locks] An idle lock connection broke.", error))
        // Checked out, a connection has no listener of the pool's: one that breaks while it takes or gives up a
        // lock would otherwise end the process. Its query fails and the lock's caller sees that.
        .on("connect", (client) => client.on("error", logBroken));
    return pool;
}

async function leaseConnection(
    pooled: boolean,
): Promise<{ client: Client | PoolClient; release: (failed: boolean) => unknown }> {
    if (pooled && insideLock.getStore() !== true) {
        // Opened outside the request that asks first, so a connection's later events log as no request's.
        const client = await outsideLogContext(() => lockPool().connect());
        return { client, release: (failed) => client.release(failed) };
    }
    const client = new Client({ ...connectionSettings(), connectionTimeoutMillis: LOCK_CHECKOUT_MS });
    client.on("error", logBroken);
    await outsideLogContext(() => client.connect());
    return { client, release: () => close(client) };
}

/** The check is the only query on the connection meanwhile, so it also finds a connection that went silent. */
function watch(client: Client | PoolClient) {
    const lost = new AbortController();
    const abort = (reason: unknown) => {
        if (!lost.signal.aborted) lost.abort(reason);
    };
    const onError = (error: Error) => abort(error);
    const onEnd = () => abort(new Error("The lock connection ended."));
    client.on("error", onError);
    client.on("end", onEnd);
    let checking = false;
    const timer = setInterval(() => {
        if (checking) return;
        checking = true;
        withDeadline(client.query("SELECT 1"), CHECK_TIMEOUT_MS, "The lock connection stopped answering.").then(() => {
            checking = false;
        }, abort);
    }, CHECK_MS);
    timer.unref?.();
    return {
        signal: lost.signal,
        stop() {
            clearInterval(timer);
            client.off("error", onError);
            client.off("end", onEnd);
        },
    };
}

/** Destroys the socket when ending does not finish, as on a half-open connection. */
async function close(client: Client | PoolClient) {
    await withDeadline(client.end(), END_TIMEOUT_MS, "The lock connection did not end.").catch(() =>
        client.connection.stream.destroy(),
    );
}

type Locked<T> = (signal: AbortSignal) => Promise<T>;

/**
 * If the connection broke, `work`'s result is replaced by a `LockLostError`, since another process may have held the
 * lock meanwhile. A failed connection is destroyed, never pooled again.
 */
async function holding<T>(
    key: string,
    lock: (client: Client | PoolClient) => Promise<boolean>,
    unlock: (client: Client | PoolClient, succeeded: boolean) => Promise<unknown>,
    work: Locked<T>,
    pooled = false,
): Promise<{ held: false } | { held: true; value: T }> {
    const { client, release } = await leaseConnection(pooled);
    let healthy = false;
    try {
        if (!(await lock(client))) {
            healthy = true;
            return { held: false };
        }
        const watching = watch(client);
        let value: T;
        try {
            // Only a pooled lock makes the locks inside it nest: holders of session locks never wait on the pool.
            const nests = pooled || insideLock.getStore() === true;
            value = await insideLock.run(nests, () => work(watching.signal));
        } catch (error) {
            watching.stop();
            const unlocked = await unlock(client, false).then(
                () => true,
                () => false,
            );
            healthy = unlocked && !watching.signal.aborted;
            throw error;
        }
        watching.stop();
        if (watching.signal.aborted) throw new LockLostError(key, watching.signal.reason);
        await unlock(client, true);
        healthy = true;
        return { held: true, value };
    } finally {
        await release(!healthy);
    }
}

/** For an operation that runs in one call, however long, such as one step of a restore or a Volume move. */
export async function withSessionLock<T>(key: string, work: Locked<T>): Promise<T> {
    const result = await holding(
        key,
        async (client) => {
            await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
            return true;
        },
        (client) => client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]),
        work,
    );
    if (!result.held) throw new Error(`The lock ${key} was not taken.`);
    return result.value;
}

/**
 * For recovery, which must leave alone what another process is still doing, and for requests, which answer busy rather
 * than hold a connection while they wait.
 */
export async function tryWithSessionLock<T>(
    key: string,
    work: Locked<T>,
): Promise<{ held: false } | { held: true; value: T }> {
    return holding(
        key,
        async (client) => {
            const { rows } = await client.query<{ locked: boolean }>(
                "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
                [key],
            );
            return rows[0]?.locked === true;
        },
        (client) => client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]),
        work,
    );
}

/**
 * The lock ends with the transaction, when `work` settles. For short critical sections, such as deciding whether a
 * build starts.
 */
export async function withTransactionLock<T>(key: string, work: Locked<T>): Promise<T> {
    const result = await holding(
        key,
        async (client) => {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
            return true;
        },
        (client, succeeded) => client.query(succeeded ? "COMMIT" : "ROLLBACK"),
        work,
        true,
    );
    if (!result.held) throw new Error(`The lock ${key} was not taken.`);
    return result.value;
}

/**
 * The two-integer form keeps it apart from every `hashtextextended` key above. Held on its own connection until
 * `release` or the connection ends, such as the active worker's. `lost` aborts once the connection breaks or stops
 * answering: whatever the lock guarded must stop.
 */
export async function tryHoldLock(
    name: string,
): Promise<{ lost: AbortSignal; release: () => Promise<void> } | undefined> {
    const client = new Client({
        connectionString: process.env.DATABASE_URL,
        keepAlive: true,
        connectionTimeoutMillis: 10_000,
        application_name: "fastploy-lock",
    });
    client.on("error", logBroken);
    await outsideLogContext(() => client.connect());
    const { rows } = await client
        .query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext('fastploy'), hashtext($1)) AS locked", [name])
        .catch(async (error: unknown) => {
            await close(client);
            throw error;
        });
    if (!rows[0]?.locked) {
        await close(client);
        return undefined;
    }
    const watching = watch(client);
    // A connection that stopped answering may stay open for minutes: its socket goes at once.
    watching.signal.addEventListener("abort", () => client.connection.stream.destroy(), { once: true });
    return {
        lost: watching.signal,
        release: async () => {
            watching.stop();
            await close(client);
        },
    };
}

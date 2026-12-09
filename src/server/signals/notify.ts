import { Client } from "pg";
import type * as z from "zod";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { withDeadline } from "../utils/deadline.utils";
import { outsideLogContext, withLogContext } from "../utils/log-context.utils";

/** PostgreSQL refuses a payload of 8000 bytes or more. */
const MAX_PAYLOAD_BYTES = 7_900;
/** How often the listening connection is checked; a connection that died quietly is replaced within this. */
const PING_MS = 30_000;
const PING_TIMEOUT_MS = 10_000;
const MAX_RETRY_MS = 30_000;
/**
 * An Agent's next long poll opens it again, and a module copy that development's hot reload replaced lets its
 * connection go.
 */
const IDLE_CLOSE_MS = 60_000;
const END_TIMEOUT_MS = 5_000;

type Listener = { handle: (payload: unknown) => unknown; reconnected?: () => unknown };

/**
 * Opened on the first `listen`. When it breaks it reopens with a growing delay and calls each listener's `reconnected`:
 * a `NOTIFY` sent while disconnected is lost.
 */
class ListenConnection {
    private readonly channels = new Map<string, Set<Listener>>();
    private client?: Client;
    private opening?: Promise<Client>;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private pingTimer?: ReturnType<typeof setInterval>;
    private idleTimer?: ReturnType<typeof setTimeout>;
    private failures = 0;
    private closed = false;
    /** The connection's queries, one after another: pg takes one query at a time. */
    private queries: Promise<unknown> = Promise.resolve();
    /** For the worker's heartbeat. */
    reconnects = 0;

    async listen(channel: string, listener: Listener): Promise<() => Promise<void>> {
        this.closed = false;
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        const listeners = this.channels.get(channel) ?? new Set();
        this.channels.set(channel, listeners);
        listeners.add(listener);
        try {
            const client = await this.connected();
            await this.query(client, `LISTEN ${quoted(channel)}`);
        } catch (error) {
            // Listening starts with the next connection, which calls `reconnected`.
            console.error(`[Signals] Could not listen on ${channel} yet; retrying.`, error);
            this.scheduleReconnect();
        }
        return () => this.unlisten(channel, listener);
    }

    /** For shutdown and tests. */
    async close(): Promise<void> {
        this.closed = true;
        this.channels.clear();
        clearTimeout(this.retryTimer);
        clearTimeout(this.idleTimer);
        this.retryTimer = undefined;
        this.idleTimer = undefined;
        const client = this.client;
        this.drop();
        if (client) await end(client);
    }

    private async unlisten(channel: string, listener: Listener) {
        const listeners = this.channels.get(channel);
        if (!listeners?.delete(listener) || listeners.size > 0) return;
        this.channels.delete(channel);
        if (this.client) await this.query(this.client, `UNLISTEN ${quoted(channel)}`).catch(() => undefined);
        if (this.channels.size > 0 || this.idleTimer) return;
        this.idleTimer = setTimeout(() => {
            this.idleTimer = undefined;
            if (this.channels.size === 0) void this.close();
        }, IDLE_CLOSE_MS);
        this.idleTimer.unref?.();
    }

    private connected(): Promise<Client> {
        if (this.client) return Promise.resolve(this.client);
        // Opened outside the request that first listened, so its events and timers log as no request's.
        this.opening ??= outsideLogContext(() => this.open()).finally(() => {
            this.opening = undefined;
        });
        return this.opening;
    }

    private async open(): Promise<Client> {
        const client = new Client({
            connectionString: process.env.DATABASE_URL,
            keepAlive: true,
            application_name: "fastploy-listen",
        });
        client.on("notification", ({ channel, payload }) => this.dispatch(channel, payload));
        client.on("error", (error) => this.lost(client, error));
        client.on("end", () => this.lost(client));
        try {
            await client.connect();
            for (const channel of this.channels.keys()) await client.query(`LISTEN ${quoted(channel)}`);
        } catch (error) {
            client.removeAllListeners("end");
            await client.end().catch(() => undefined);
            throw error;
        }
        this.client = client;
        this.pingTimer = setInterval(() => void this.ping(client), PING_MS);
        this.pingTimer.unref?.();
        return client;
    }

    private query(client: Client, sql: string) {
        const next = this.queries.then(() => client.query(sql));
        this.queries = next.catch(() => undefined);
        return next;
    }

    private async ping(client: Client) {
        try {
            await withDeadline(this.query(client, "SELECT 1"), PING_TIMEOUT_MS, "PostgreSQL did not answer.");
        } catch (error) {
            this.lost(client, error);
        }
    }

    private dispatch(channel: string, payload: string | undefined) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(payload ?? "null");
        } catch {
            console.warn(`[Signals] Ignored a ${channel} signal that is not JSON.`);
            return;
        }
        // Each handler logs in a context of its own, which names the Compute it works on.
        for (const { handle } of this.channels.get(channel) ?? [])
            void withLogContext({}, () => Promise.resolve().then(() => handle(parsed)), { notes: true }).catch(
                (error: unknown) => console.error(`[Signals] A ${channel} listener failed.`, error),
            );
    }

    private drop() {
        clearInterval(this.pingTimer);
        this.pingTimer = undefined;
        this.client = undefined;
        this.queries = Promise.resolve();
    }

    private lost(client: Client, error?: unknown) {
        if (this.client !== client) return;
        this.drop();
        void end(client);
        if (this.closed) return;
        console.warn("[Signals] The listening connection to PostgreSQL broke; opening it again.", error ?? "");
        this.scheduleReconnect();
    }

    private scheduleReconnect() {
        if (this.closed || this.retryTimer) return;
        const delay = Math.min(MAX_RETRY_MS, 500 * 2 ** this.failures);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.reconnect();
        }, delay);
        this.retryTimer.unref?.();
    }

    private async reconnect() {
        try {
            await this.connected();
        } catch (error) {
            this.failures += 1;
            console.warn("[Signals] PostgreSQL is not reachable for listening yet.", error);
            this.scheduleReconnect();
            return;
        }
        this.failures = 0;
        this.reconnects += 1;
        for (const listeners of this.channels.values())
            for (const { reconnected } of listeners)
                void Promise.resolve()
                    .then(() => reconnected?.())
                    .catch((error: unknown) =>
                        console.error("[Signals] Reading state after a reconnect failed.", error),
                    );
    }
}

/** Destroys the socket when ending does not finish, as on a half-open connection. */
async function end(client: Client) {
    await withDeadline(client.end(), END_TIMEOUT_MS, "The connection did not end.").catch(() =>
        client.connection.stream.destroy(),
    );
}

/** Never inside a UTF-8 character. */
export function truncateToBytes(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text) <= maxBytes) return text;
    let bytes = 0;
    let cut = "";
    for (const character of text) {
        bytes += Buffer.byteLength(character);
        if (bytes > maxBytes) break;
        cut += character;
    }
    return cut;
}

/** Channel names are fixed identifiers of this codebase, quoted for `LISTEN`, which takes no parameters. */
function quoted(channel: string) {
    if (!/^[a-z_]+$/.test(channel)) throw new Error(`Invalid channel ${channel}.`);
    return `"${channel}"`;
}

/**
 * Its own connection (`fastploy-notify`), outside Prisma's pool, so an announcing request waits on no pooled
 * connection. Signals published in one event-loop turn go out in one statement, one statement after another, so order
 * is kept. A failed statement is sent once more on a new connection; each attempt gets 10 s. The connection closes
 * after a minute idle.
 */
class NotifySender {
    private client?: Promise<Client>;
    private pending: { channel: string; body: string; sent: PromiseWithResolvers<void> }[] = [];
    private flushing = false;
    private idleTimer?: ReturnType<typeof setTimeout>;

    send(channel: string, body: string): Promise<void> {
        const sent = Promise.withResolvers<void>();
        this.pending.push({ channel, body, sent });
        this.schedule();
        return sent.promise;
    }

    async close(): Promise<void> {
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        const client = this.client;
        this.client = undefined;
        if (client) await client.then(end, () => undefined);
    }

    private schedule() {
        if (this.flushing || this.pending.length === 0) return;
        this.flushing = true;
        clearTimeout(this.idleTimer);
        queueMicrotask(() => void this.flush());
    }

    private async flush() {
        const batch = this.pending.splice(0);
        const calls = batch.map((_, index) => `pg_notify($${2 * index + 1}, $${2 * index + 2})`).join(", ");
        const statement = `SELECT ${calls}`;
        const params = batch.flatMap(({ channel, body }) => [channel, body]);
        try {
            await this.sendOnce(statement, params).catch((error: unknown) => {
                // The connection may have broken without a word, as a half-open one does: a new connection sends the
                // batch once more. Should the first have gone out after all, every listener gets it twice, and each
                // takes a repeat as it comes: the worker claims rows with conditional updates and follows a rollout
                // once, reconciles and live changes read the state again, and the live status stream announces a
                // failure once. A repeated Compute watch `start` still comes before a later `stop` from this process.
                console.warn("[Signals] Sending signals failed; sending them again on a new connection.", error);
                CatchUtils.detach(this.close(), "[Signals] Closing the connection that sends signals");
                return this.sendOnce(statement, params);
            });
            for (const { sent } of batch) sent.resolve();
        } catch (error) {
            CatchUtils.detach(this.close(), "[Signals] Closing the connection that sends signals");
            for (const { sent } of batch) sent.reject(error);
        } finally {
            this.flushing = false;
            this.schedule();
            if (!this.flushing) this.closeWhenIdle();
        }
    }

    private async sendOnce(statement: string, params: string[]) {
        const send = async () => {
            const client = await this.connected();
            await client.query(statement, params);
        };
        await withDeadline(send(), PING_TIMEOUT_MS, "PostgreSQL did not take the signal.");
    }

    private connected(): Promise<Client> {
        this.client ??= outsideLogContext(async () => {
            const client = new Client({
                connectionString: process.env.DATABASE_URL,
                keepAlive: true,
                connectionTimeoutMillis: PING_TIMEOUT_MS,
                application_name: "fastploy-notify",
            });
            client.on("error", (error) => {
                console.warn("[Signals] The connection that sends signals broke.", error);
                if (this.client === connecting) this.client = undefined;
            });
            await client.connect();
            return client;
        });
        const connecting = this.client;
        connecting.catch(() => {
            if (this.client === connecting) this.client = undefined;
        });
        return connecting;
    }

    private closeWhenIdle() {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => void this.close(), IDLE_CLOSE_MS);
        this.idleTimer.unref?.();
    }
}

const connection = new ListenConnection();
const sender = new NotifySender();

export function listenReconnects(): number {
    return connection.reconnects;
}

/** For shutdown and tests. */
export async function closeListenConnection(): Promise<void> {
    await Promise.all([connection.close(), sender.close()]);
}

/**
 * `publish` never throws: what it announces is already in the database, and the listener reads that state again
 * whenever its connection comes back. `listen` resolves once the channel is listened on, or once a retry is scheduled.
 */
export function defineSignal<Schema extends z.ZodType>(channel: string, schema: Schema) {
    return {
        channel,
        async publish(payload: z.input<Schema>): Promise<void> {
            try {
                const body = JSON.stringify(schema.parse(payload));
                if (Buffer.byteLength(body) > MAX_PAYLOAD_BYTES) throw new Error("The payload is too large.");
                await sender.send(channel, body);
            } catch (error) {
                console.error(`[Signals] Could not send ${channel}.`, error);
            }
        },
        listen(handle: (payload: z.output<Schema>) => unknown, reconnected?: () => unknown) {
            return connection.listen(channel, {
                handle: (raw) => {
                    const parsed = schema.safeParse(raw);
                    if (parsed.success) return handle(parsed.data);
                    console.warn(`[Signals] Ignored a ${channel} signal that does not match its schema.`);
                    return undefined;
                },
                reconnected,
            });
        },
    };
}

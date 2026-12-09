import { EventEmitter } from "node:events";
import * as z from "zod";

vi.unmock("@/server/signals/notify");

const pg = vi.hoisted(() => ({
    clients: [] as {
        queries: string[];
        params: unknown[][];
        hangOn?: string;
        failNext?: Error;
        end: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
        emit: (event: string, ...args: unknown[]) => boolean;
    }[],
    endHangs: false,
    /** How many of the next queries, on any connection, fail. */
    failQueries: 0,
    /** Whether connecting never finishes, as against a host that drops the packets. */
    connectHangs: false,
}));
vi.mock("pg", () => ({
    Client: class extends EventEmitter {
        queries: string[] = [];
        params: unknown[][] = [];
        hangOn?: string;
        failNext?: Error;
        end = vi.fn(() => (pg.endHangs ? new Promise(() => undefined) : Promise.resolve()));
        destroy = vi.fn();
        connection = { stream: { destroy: this.destroy } };
        constructor() {
            super();
            pg.clients.push(this);
        }
        async connect() {
            if (pg.connectHangs) await new Promise(() => undefined);
            return this;
        }
        query(sql: string, params: unknown[] = []) {
            this.queries.push(sql);
            this.params.push(params);
            const failure = this.failNext ?? (pg.failQueries > 0 ? new Error("connection refused") : undefined);
            if (!this.failNext && pg.failQueries > 0) pg.failQueries -= 1;
            this.failNext = undefined;
            if (failure) return Promise.reject(failure);
            return sql === this.hangOn ? new Promise(() => undefined) : Promise.resolve({ rows: [] });
        }
    },
}));

import { closeListenConnection, defineSignal, listenReconnects, truncateToBytes } from "./notify";

const testSignal = defineSignal("fastploy_test", z.object({ id: z.string() }));

describe("signals between processes", () => {
    beforeEach(() => {
        pg.clients.length = 0;
        pg.endHangs = false;
        pg.failQueries = 0;
        pg.connectHangs = false;
        vi.useFakeTimers();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(async () => {
        pg.endHangs = false;
        await closeListenConnection();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("sends what one turn publishes in one statement on its own connection, and only logs a failure", async () => {
        await Promise.all([testSignal.publish({ id: "a" }), testSignal.publish({ id: "b" })]);
        const [sender] = pg.clients;
        assert.isDefined(sender);
        expect(sender.queries).toEqual(["SELECT pg_notify($1, $2), pg_notify($3, $4)"]);
        expect(sender.params[0]).toEqual([
            "fastploy_test",
            JSON.stringify({ id: "a" }),
            "fastploy_test",
            JSON.stringify({ id: "b" }),
        ]);

        // A connection that broke unnoticed: the signal goes out again on a new one, and the next one there too.
        sender.failNext = new Error("connection reset");
        await expect(testSignal.publish({ id: "c" })).resolves.toBeUndefined();
        await testSignal.publish({ id: "d" });
        expect(pg.clients).toHaveLength(2);
        expect(pg.clients[1]?.params).toEqual([
            ["fastploy_test", JSON.stringify({ id: "c" })],
            ["fastploy_test", JSON.stringify({ id: "d" })],
        ]);
        expect(sender.end).toHaveBeenCalled();
        expect(console.error).not.toHaveBeenCalled();

        // PostgreSQL out of reach twice in a row: the signal is lost, and only logged.
        pg.failQueries = 2;
        await expect(testSignal.publish({ id: "e" })).resolves.toBeUndefined();
        await expect(testSignal.publish({ id: "x".repeat(8_000) })).resolves.toBeUndefined();
        expect(console.error).toHaveBeenCalledWith(
            "[Signals] Could not send fastploy_test.",
            new Error("connection refused"),
        );
        expect(console.error).toHaveBeenCalledWith(
            "[Signals] Could not send fastploy_test.",
            new Error("The payload is too large."),
        );
        // The broken connection is replaced for the next signal.
        await testSignal.publish({ id: "f" });
        expect(pg.clients.at(-1)?.params.at(-1)).toEqual(["fastploy_test", JSON.stringify({ id: "f" })]);
    });

    it("keeps the order signals were published in, a batch sent again included", async () => {
        await testSignal.publish({ id: "warm" });
        const [first] = pg.clients;
        assert.isDefined(first);
        first.failNext = new Error("connection reset");
        // A Compute's watches start, and stop while the start is still being sent.
        const start = testSignal.publish({ id: "start" });
        await Promise.resolve();
        const stop = testSignal.publish({ id: "stop" });
        await Promise.all([start, stop]);

        const sent = pg.clients.flatMap((client) => client.params).map((params) => params[1]);
        expect(sent).toEqual([
            JSON.stringify({ id: "warm" }),
            JSON.stringify({ id: "start" }),
            JSON.stringify({ id: "start" }),
            JSON.stringify({ id: "stop" }),
        ]);
    });

    it("gives up on a signal after two attempts of 10 s each, connecting included", async () => {
        pg.connectHangs = true;
        let settled = false;
        const published = testSignal.publish({ id: "a" }).then(() => {
            settled = true;
        });
        await vi.advanceTimersByTimeAsync(19_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await published;
        expect(console.error).toHaveBeenCalledWith(
            "[Signals] Could not send fastploy_test.",
            new Error("PostgreSQL did not take the signal."),
        );
    });

    it("replaces a connection that stops answering its check, destroys its socket, and reads the state again", async () => {
        pg.endHangs = true;
        const received: unknown[] = [];
        const reconnected = vi.fn();
        await testSignal.listen((payload) => void received.push(payload), reconnected);
        const [first] = pg.clients;
        assert.isDefined(first);
        expect(first.queries).toContain('LISTEN "fastploy_test"');
        const before = listenReconnects();

        // Half open: the check never answers.
        first.hangOn = "SELECT 1";
        await vi.advanceTimersByTimeAsync(30_000 + 10_000);
        await vi.advanceTimersByTimeAsync(5_000 + 500);

        expect(first.destroy).toHaveBeenCalled();
        const second = pg.clients[1];
        assert.isDefined(second);
        expect(second.queries).toContain('LISTEN "fastploy_test"');
        expect(reconnected).toHaveBeenCalledOnce();
        expect(listenReconnects()).toBe(before + 1);

        second.emit("notification", { channel: "fastploy_test", payload: JSON.stringify({ id: "after" }) });
        second.emit("notification", { channel: "fastploy_test", payload: "not json" });
        second.emit("notification", { channel: "fastploy_test", payload: JSON.stringify({ wrong: true }) });
        await vi.waitFor(() => expect(received).toEqual([{ id: "after" }]));
    });

    it("closes the connection a minute after its last listener left, and opens it again for the next", async () => {
        const stop = await testSignal.listen(() => undefined);
        const [first] = pg.clients;
        assert.isDefined(first);

        await stop();
        expect(first.queries).toContain('UNLISTEN "fastploy_test"');
        await vi.advanceTimersByTimeAsync(59_000);
        expect(first.end).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(first.end).toHaveBeenCalled();

        await testSignal.listen(() => undefined);
        expect(pg.clients).toHaveLength(2);
    });

    it("cuts text to a number of bytes without splitting a character", () => {
        expect(truncateToBytes("abc", 10)).toBe("abc");
        expect(truncateToBytes("ééé", 5)).toBe("éé");
        expect(Buffer.byteLength(truncateToBytes("€".repeat(10), 7))).toBe(6);
    });
});

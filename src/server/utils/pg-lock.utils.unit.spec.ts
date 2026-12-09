import type { EventEmitter } from "node:events";

vi.unmock("@/server/utils/pg-lock.utils");

const pg = vi.hoisted(() => ({ pools: [] as EventEmitter[], clients: [] as EventEmitter[] }));
vi.mock("pg", async () => {
    const { EventEmitter } = await import("node:events");
    class FakeClient extends EventEmitter {
        connection = { stream: { destroy: vi.fn() } };
        constructor() {
            super();
            pg.clients.push(this);
        }
        async connect() {
            return this;
        }
        async query() {
            return { rows: [{ locked: true }] };
        }
        async end() {}
        release() {}
    }
    class FakePool extends EventEmitter {
        constructor() {
            super();
            pg.pools.push(this);
        }
        async connect() {
            const client = new FakeClient();
            this.emit("connect", client);
            return client;
        }
    }
    return { Client: FakeClient, Pool: FakePool };
});

import { withSessionLock, withTransactionLock } from "./pg-lock.utils";

describe("lock connections", () => {
    beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => undefined));
    afterEach(() => vi.restoreAllMocks());

    it("logs, rather than ending the process, an error of a lock connection outside a held lock", async () => {
        await withTransactionLock("fastploy:test:pooled", async () => "pooled");
        await withSessionLock("fastploy:test:own", async () => "own");

        const [pooled, own] = pg.clients;
        assert.isDefined(pooled);
        assert.isDefined(own);
        for (const client of [pooled, own]) {
            expect(() => client.emit("error", new Error("socket hang up"))).not.toThrow();
        }
        expect(console.warn).toHaveBeenCalledWith("[Locks] A lock connection broke.", new Error("socket hang up"));
        expect(console.warn).toHaveBeenCalledTimes(2);
    });
});

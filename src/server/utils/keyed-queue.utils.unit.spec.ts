const locks = vi.hoisted(() => ({
    withTransactionLock: vi.fn((_key: string, work: () => Promise<unknown>) => work()),
}));
vi.mock("./pg-lock.utils", () => locks);

import { KeyedQueue } from "./keyed-queue.utils";

describe("KeyedQueue", () => {
    it("runs tasks with one key in turn, others alongside, and goes on after a failure", async () => {
        const queue = new KeyedQueue();
        const events: string[] = [];
        const task =
            (name: string, fail = false) =>
            async () => {
                events.push(`${name}:start`);
                await Promise.resolve();
                events.push(`${name}:end`);
                if (fail) throw new Error(name);
                return name;
            };
        const results = await Promise.allSettled([
            queue.run("a", task("a1", true)),
            queue.run("a", task("a2")),
            queue.run("b", task("b1")),
        ]);
        expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
        expect(events.indexOf("a2:start")).toBeGreaterThan(events.indexOf("a1:end"));
        expect(events.indexOf("b1:start")).toBeLessThan(events.indexOf("a1:end"));
    });
});

describe("KeyedQueue deadline", () => {
    afterEach(() => vi.useRealTimers());

    it("fails a task that never finishes after 10 minutes and runs the next one", async () => {
        vi.useFakeTimers();
        const queue = new KeyedQueue();
        const hung = queue.run("compute-1", () => new Promise(() => undefined));
        const hungAssertion = expect(hung).rejects.toThrow("did not finish within 10 minutes");
        const next = queue.run("compute-1", async () => "built");

        await vi.advanceTimersByTimeAsync(10 * 60_000);

        await hungAssertion;
        await expect(next).resolves.toBe("built");
    });
});

describe("KeyedQueue across processes", () => {
    it("holds no PostgreSQL lock without a prefix", async () => {
        await new KeyedQueue().run("compute-1", async () => "done");
        expect(locks.withTransactionLock).not.toHaveBeenCalled();
    });

    it("holds the prefixed key's advisory lock for each turn, one turn of this process at a time", async () => {
        const queue = new KeyedQueue("fastploy:registry");
        const held: string[] = [];
        locks.withTransactionLock.mockImplementation(async (key, work) => {
            held.push(`lock ${key}`);
            try {
                return await work();
            } finally {
                held.push(`unlock ${key}`);
            }
        });

        await Promise.all([
            queue.run("compute-1", async () => held.push("first")),
            queue.run("compute-1", async () => held.push("second")),
        ]);

        expect(held).toEqual([
            "lock fastploy:registry:compute-1",
            "first",
            "unlock fastploy:registry:compute-1",
            "lock fastploy:registry:compute-1",
            "second",
            "unlock fastploy:registry:compute-1",
        ]);
    });
});

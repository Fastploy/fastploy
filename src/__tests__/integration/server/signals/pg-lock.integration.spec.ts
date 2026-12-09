import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import {
    LockLostError,
    MAX_LOCK_CONNECTIONS,
    tryWithSessionLock,
    withSessionLock,
    withTransactionLock,
} from "@/server/utils/pg-lock.utils";

describe("advisory locks on PostgreSQL", () => {
    const ctx = createPrismaTestContext("pg-lock");
    const db = () => ctx.getDataAccess().client;

    /** Ends this database's backends that hold an advisory lock, as a dropped connection would. */
    const terminateHolders = () =>
        db().$executeRawUnsafe(`SELECT pg_terminate_backend(pid) FROM pg_locks
            WHERE locktype = 'advisory' AND granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);

    /** This database's lock connections, idle or not. */
    const lockConnections = async () => {
        const [row] = await db().$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = 'fastploy-lock'`;
        return Number(row?.count ?? 0);
    };

    it.each([
        ["session", withSessionLock],
        ["transaction", withTransactionLock],
    ] as const)(
        "fails a %s lock's work whose connection broke, and lets the work see it at once",
        async (_kind, lock) => {
            vi.spyOn(console, "warn").mockImplementation(() => undefined);
            let sawIt = false;

            const work = lock(`fastploy:test:lost-${_kind}`, async (signal) => {
                await terminateHolders();
                await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 15_000 });
                sawIt = true;
                return "done";
            });

            await expect(work).rejects.toBeInstanceOf(LockLostError);
            expect(sawIt).toBe(true);
            // The lock is free again for the next holder.
            await expect(lock(`fastploy:test:lost-${_kind}`, async () => "next")).resolves.toBe("next");
        },
    );

    it.each([
        ["session", withSessionLock],
        ["transaction", withTransactionLock],
    ] as const)(
        "fails, without ending the process, a %s lock whose connection breaks while it waits",
        async (kind, lock) => {
            vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const key = `fastploy:test:waiting-${kind}`;
            const holding = Promise.withResolvers<void>();
            const held = withSessionLock(key, () => holding.promise);
            await vi.waitFor(async () =>
                expect(await tryWithSessionLock(key, async () => undefined)).toEqual({ held: false }),
            );

            const failed = expect(lock(key, async () => "never")).rejects.toThrow(
                "terminating connection due to administrator command",
            );
            await vi.waitFor(async () => {
                const [row] = await db().$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event = 'advisory'`;
                expect(Number(row?.count)).toBe(1);
            });
            await db().$executeRawUnsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event = 'advisory'`);

            await failed;
            holding.resolve();
            await held;
            // The process goes on, and so do its locks.
            await expect(lock(key, async () => "after")).resolves.toBe("after");
        },
    );

    it("takes a session lock only when no one holds it", async () => {
        const holding = Promise.withResolvers<void>();
        const held = withSessionLock("fastploy:test:try", () => holding.promise);
        await vi.waitFor(async () =>
            expect(await tryWithSessionLock("fastploy:test:try", async () => undefined)).toEqual({ held: false }),
        );

        holding.resolve();
        await held;
        const ran = vi.fn(async () => undefined);
        await expect(tryWithSessionLock("fastploy:test:try", ran)).resolves.toEqual({ held: true, value: undefined });
        expect(ran).toHaveBeenCalledOnce();
    });

    it("holds many short locks at once on a few connections, and a lock nested in one never waits for the pool", async () => {
        const most = { connections: 0 };
        const watching = setInterval(() => {
            void lockConnections().then((count) => {
                most.connections = Math.max(most.connections, count);
            });
        }, 20);
        onTestFinished(() => clearInterval(watching));

        const results = await Promise.all(
            Array.from({ length: 60 }, (_, index) =>
                withTransactionLock(`fastploy:test:many-${index}`, async () => {
                    // A build start inside an App's lock: nested, on a connection past the cap.
                    const nested = await withTransactionLock(`fastploy:test:nested-${index}`, async () => index);
                    await new Promise((resolve) => setTimeout(resolve, 50));
                    return nested;
                }),
            ),
        );

        expect(results).toEqual(Array.from({ length: 60 }, (_, index) => index));
        // Every outer lock waits for one of the pool's connections; each holds one nested lock at most.
        expect(most.connections).toBeLessThanOrEqual(2 * MAX_LOCK_CONNECTIONS);
    });
});

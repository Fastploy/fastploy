import { setTimeout as delay } from "node:timers/promises";
import { connectionsIdleInTransaction } from "@/__tests__/pg-activity.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import { LEASE_CONNECTIONS, tryWithLease, withLease } from "@/server/utils/lease.utils";
import { LockLostError } from "@/server/utils/pg-lock.utils";

/**
 * Leases keep no state in the process: whoever holds one is the row's owner, so two holders in this test stand for
 * two processes, the API and a worker or two workers, exactly as they would contend.
 */
describe("leases on PostgreSQL", () => {
    const ctx = createPrismaTestContext("lease");
    const db = () => ctx.getDataAccess().client;
    const expire = (key: string) =>
        db().$executeRaw`UPDATE "Lease" SET "expiresAt" = now() - interval '1 second' WHERE "key" = ${key}`;

    it("lets one holder in at a time: another waits for the lease, and a try leaves it alone", async () => {
        const key = "fastploy:test:contend";
        const events: string[] = [];
        const release = Promise.withResolvers<void>();
        const first = withLease(key, async () => {
            events.push("first in");
            await release.promise;
            events.push("first out");
        });
        await vi.waitFor(() => expect(events).toEqual(["first in"]));

        const second = withLease(key, async () => events.push("second in"));
        await expect(tryWithLease(key, async () => "never")).resolves.toEqual({ held: false });
        await delay(200);
        expect(events).toEqual(["first in"]);

        release.resolve();
        await Promise.all([first, second]);
        expect(events).toEqual(["first in", "first out", "second in"]);
        await expect(tryWithLease(key, async () => "free")).resolves.toEqual({ held: true, value: "free" });
        expect(await db().lease.count()).toBe(0);
    });

    it("takes over a lease its holder let expire, as when that process died", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const key = "fastploy:test:died";
        await db().lease.create({ data: { key, owner: "a-process-that-died", expiresAt: new Date(Date.now() - 1) } });

        await expect(withLease(key, async () => "taken over")).resolves.toBe("taken over");
        expect(warn).toHaveBeenCalledWith(`[Locks] Took over the lease ${key}, which its holder let expire.`);
    });

    it("tells a holder whose lease expired that it lost it, and fences out its writes once another took over", async () => {
        const key = "fastploy:test:expired";
        const outcome: { aborted?: boolean; write?: unknown } = {};
        const stale = withLease(
            key,
            async (lease) => {
                // Stalled past its expiry, as a process that stopped answering would.
                await expire(key);
                await vi.waitFor(() => expect(lease.signal.aborted).toBe(true), { timeout: 5_000 });
                outcome.aborted = true;
                await expect(tryWithLease(key, async () => "next holder")).resolves.toEqual({
                    held: true,
                    value: "next holder",
                });
                outcome.write = await lease.fenced(async () => "written").catch((error: unknown) => error);
                return "done";
            },
            { ttlMs: 900 },
        );

        await expect(stale).rejects.toBeInstanceOf(LockLostError);
        expect(outcome.aborted).toBe(true);
        expect(outcome.write).toBeInstanceOf(LockLostError);
    });

    it("keeps a lease past its 30 seconds while its holder renews it", async () => {
        const key = "fastploy:test:renewed";
        const value = await withLease(
            key,
            async (lease) => {
                // Three times its time to live: renewed every third of it.
                await delay(1_800);
                await expect(tryWithLease(key, async () => "never")).resolves.toEqual({ held: false });
                return lease.fenced(async () => "still held");
            },
            { ttlMs: 600 },
        );

        expect(value).toBe("still held");
    });

    it("fails a waiter once its wait runs out", async () => {
        const key = "fastploy:test:wait";
        const acquired = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const held = withLease(key, () => {
            acquired.resolve();
            return release.promise;
        });
        // Polling with tryWithLease raced the holder: on a busy machine the poll took the free lease itself first.
        await acquired.promise;
        await expect(tryWithLease(key, async () => undefined)).resolves.toEqual({ held: false });

        await expect(withLease(key, async () => "never", { waitMs: 300 })).rejects.toThrow(
            `The lease ${key} was not free within 0.3 s.`,
        );
        release.resolve();
        await held;
    });

    it("holds no transaction and at most two connections while many holders wait on a slow call", async () => {
        const seen: string[][] = [];
        let most = 0;
        const watching = setInterval(() => {
            void db().$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_stat_activity
                    WHERE datname = current_database() AND application_name = 'fastploy-lease'`.then(([row]) => {
                most = Math.max(most, Number(row?.count ?? 0));
            });
        }, 20);
        onTestFinished(() => clearInterval(watching));

        await Promise.all(
            Array.from({ length: 20 }, (_, index) =>
                withLease(`fastploy:test:many-${index}`, async () => {
                    // A stand-in for a slow call to a Server's Agent.
                    seen.push(await connectionsIdleInTransaction());
                    await delay(100);
                }),
            ),
        );

        expect(seen).toEqual(Array.from({ length: 20 }, () => []));
        expect(most).toBeLessThanOrEqual(LEASE_CONNECTIONS);
    });
});

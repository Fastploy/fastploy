import { setTimeout as delay } from "node:timers/promises";
import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";

/**
 * A test that times out keeps running: Vitest stops waiting for it but cannot stop the work it started. Its next
 * queries then race the next test's TRUNCATE, which PostgreSQL ended with "deadlock detected" (40P01).
 */
describe("createPrismaTestContext", () => {
    const ctx = createPrismaTestContext("prisma-test-context");
    // The first two tests run in order on purpose: the work the first leaves running must straddle the second's
    // beforeEach, where the TRUNCATE happens. Run alone, the second test fails on `abandoned` being undefined.
    let abandoned: Promise<unknown> | undefined;

    it("leaves a transaction running, as a test that timed out does", async () => {
        const { client } = ctx.getDataAccess();
        const tables = await client.$queryRaw<{ tablename: string }[]>`
            SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
        const first = tables[0]?.tablename;
        const last = tables.at(-1)?.tablename;
        // TRUNCATE locks the tables in this order, so it would hold the first while it waits for the last, which this
        // transaction holds while it waits for the first.
        abandoned = client.$transaction(
            async (tx) => {
                await tx.$queryRawUnsafe(`SELECT 1 FROM "${last}" LIMIT 1`);
                await delay(500);
                await tx.$queryRawUnsafe(`SELECT 1 FROM "${first}" LIMIT 1`);
            },
            { timeout: 10_000 },
        );
        await delay(50);
    });

    it("empties every table only once the work left running is done, without a deadlock", async () => {
        await expect(abandoned).resolves.toBeUndefined();
        await createTestOrganizationAndCompute("kept");
        expect(await ctx.getDataAccess().client.organization.count()).toBe(1);
    });

    it("starts each test with empty tables", async () => {
        expect(await ctx.getDataAccess().client.organization.count()).toBe(0);
    });
});

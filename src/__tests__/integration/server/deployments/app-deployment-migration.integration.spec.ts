import { readdir } from "node:fs/promises";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { createDatabaseFromTemplate } from "@/__tests__/prisma-test.utils";

/**
 * The integration project's global setup installs a fresh database with `prisma migrate deploy` once: the template
 * every spec copies. A copy keeps its migration history, so reading one proves the whole chain applies to an empty
 * database without a second server and CLI run of its own, which on a busy CI runner ran past its timeouts.
 */
describe("fresh deployment database installation", () => {
    it("applies the complete migration chain including durable deployment state", async () => {
        const client = new PrismaClient({
            adapter: new PrismaPg({ connectionString: await createDatabaseFromTemplate("fresh-installation") }),
        });
        try {
            const applied = await client.$queryRaw<{ migration_name: string }[]>`
                SELECT migration_name FROM _prisma_migrations
                WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`;
            const folders = (await readdir("prisma/migrations", { withFileTypes: true }))
                .filter((entry) => entry.isDirectory())
                .map(({ name }) => name)
                .sort();
            expect(applied.map(({ migration_name }) => migration_name)).toEqual(folders);
            expect(folders).toContain("20260911010000_durable_app_deployments");
            expect(await client.appDeployment.count()).toBe(0);
        } finally {
            await client.$disconnect();
        }
    });
});

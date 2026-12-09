import { setTimeout as delay } from "node:timers/promises";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, inject } from "vitest";
import dataAccess from "@/server/adapters/db.client";

export async function createTestOrganizationAndCompute(label: string) {
    const suffix = crypto.randomUUID();
    const organization = await dataAccess.client.organization.create({
        data: {
            id: crypto.randomUUID(),
            name: `${label} Organization`,
            slug: `${label}-${suffix}`,
            createdAt: new Date(),
        },
    });
    const compute = await dataAccess.client.compute.create({
        data: {
            organizationId: organization.id,
            name: `${label} Compute`,
            status: "READY",
        },
    });
    return { organization, compute };
}

export async function createTestProjectAndEnvironment(label: string, organizationId: string, computeId: string) {
    const project = await dataAccess.client.project.create({
        data: { name: `${label} Project`, organizationId },
    });
    const environment = await dataAccess.client.environment.create({
        data: {
            id: crypto.randomUUID(),
            organizationId,
            projectId: project.id,
            computeId,
            name: "Production",
            slug: "production",
            type: "PRODUCTION",
            protected: true,
        },
    });
    return { project, environment };
}

/**
 * An isolated PostgreSQL 18 database per file, copied from the template `postgres-global-setup.ts` prepares once per
 * run, so files run in parallel. Registers its own beforeAll, beforeEach and afterAll hooks.
 * It points `dataAccess.client` at the test database, so statically imported services use it.
 * A file whose tests run side by side (`describe.concurrent`) passes `{ concurrent: true }`: no test then empties the
 * tables while another uses them, so each test makes rows of its own and reads only those.
 */
export function createPrismaTestContext(label: string, { concurrent = false }: { concurrent?: boolean } = {}) {
    let testClient: PrismaClient;
    let databaseUrl: string;
    let truncateAllTables: string;
    let recorded: string[] | undefined;

    beforeAll(async () => {
        process.env.FP_ENCRYPTION_KEY = process.env.FP_ENCRYPTION_KEY ?? "test-encryption-key";
        databaseUrl = await createDatabaseFromTemplate(label);
        process.env.DATABASE_URL = databaseUrl;
        const client = new PrismaClient({
            adapter: new PrismaPg({ connectionString: databaseUrl }),
            log: [{ emit: "event", level: "query" }],
        });
        client.$on("query", (event) => recorded?.push(event.query));
        testClient = client;
        dataAccess.client = testClient;
        const tables = await testClient.$queryRaw<{ tablename: string }[]>`
            SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
        truncateAllTables = `TRUNCATE ${tables.map(({ tablename }) => `"${tablename}"`).join(", ")} CASCADE`;
    }, 60_000);

    beforeEach(async () => {
        if (!concurrent) await emptyTables(testClient, truncateAllTables);
    });

    afterAll(async () => {
        await testClient?.$disconnect();
    });

    function getDataAccess() {
        return dataAccess;
    }

    /** Runs `operation` and returns its result with every SQL statement it sent, in order. */
    async function recordQueries<T>(operation: () => Promise<T>) {
        const queries: string[] = [];
        recorded = queries;
        try {
            return { result: await operation(), queries };
        } finally {
            recorded = undefined;
        }
    }

    return {
        getDataAccess,
        recordQueries,
        get databaseUrl() {
            return databaseUrl;
        },
    };
}

/** How long work an earlier test left running may take before the next test gives up on a clean database. */
const LEFTOVER_WORK_TIMEOUT_MS = 30_000;

const TRUNCATE_TIMEOUT_MS = 30_000;

/**
 * Empties every table once no other connection to the file's database is inside a query or transaction. A test that
 * timed out goes on running, and its transaction holding one table while waiting for another that TRUNCATE held
 * deadlocked with it (40P01).
 */
async function emptyTables(client: PrismaClient, truncate: string) {
    const deadline = Date.now() + LEFTOVER_WORK_TIMEOUT_MS;
    for (;;) {
        await untilOtherWorkEnds(client, deadline);
        // Last resort, for a transaction that begins between that check and TRUNCATE's locks: TRUNCATE waits only a
        // moment for each lock, gives up well before PostgreSQL looks for deadlocks (deadlock_timeout, 1 s), and runs
        // again once that transaction has ended.
        try {
            // TRUNCATE of every table took up to 8 seconds on a machine running two gates, past the 5 seconds
            // Prisma gives a transaction by default, and the next test failed on the expired transaction.
            await client.$transaction(
                async (transaction) => {
                    await transaction.$executeRawUnsafe("SET LOCAL lock_timeout = '200ms'");
                    await transaction.$executeRawUnsafe(truncate);
                },
                { maxWait: TRUNCATE_TIMEOUT_MS, timeout: TRUNCATE_TIMEOUT_MS },
            );
            return;
        } catch (error) {
            if (!String(error).includes("55P03") || Date.now() > deadline) throw error;
        }
    }
}

async function untilOtherWorkEnds(client: PrismaClient, deadline: number) {
    for (;;) {
        const busy = await client.$queryRaw<{ query: string }[]>`
            SELECT query FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
                AND backend_type = 'client backend' AND state <> 'idle'`;
        if (busy.length === 0) return;
        if (Date.now() > deadline)
            throw new Error(
                `An earlier test left database work running: ${busy.map(({ query }) => query.slice(0, 200)).join(" | ")}`,
            );
        await delay(25);
    }
}

/** A new database copied from the migrated template, with its migration history; nothing truncates it. */
export async function createDatabaseFromTemplate(label: string) {
    const url = new URL(inject("postgresTemplateUrl"));
    const template = url.pathname.slice(1);
    const database = `${label.replaceAll(/\W/g, "_").slice(0, 20)}_${crypto.randomUUID().replaceAll("-", "")}`;
    url.pathname = "/postgres";
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
    try {
        await admin.$executeRawUnsafe(`CREATE DATABASE "${database}" TEMPLATE "${template}"`);
    } finally {
        await admin.$disconnect();
    }
    url.pathname = `/${database}`;
    return url.toString();
}

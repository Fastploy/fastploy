import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { TestProject } from "vitest/node";
import { pinDockerHost, reachPostgres } from "./testcontainers-network.utils";
import { stopTestContainer, testContainerOwnerLabels } from "./testcontainers-owner.utils";

declare module "vitest" {
    interface ProvidedContext {
        postgresTemplateUrl: string;
    }
}

/** The PostgreSQL image of every test database: the integration projects and the e2e suite. */
export const POSTGRES_TEST_IMAGE =
    "postgres:19.0-alpine3.24@sha256:aa5f1dbf672ed8bedc75f350272ce9614808adb0891aeed17ddcc7178b210cb4";

/**
 * Fails with why the server could not be reached when the container runtime takes connections on its published port
 * and never passes them on; otherwise with Prisma's error.
 */
async function failUnreachable(url: string, error: unknown): Promise<never> {
    const { hostname, port } = new URL(url);
    if ((await reachPostgres(hostname, Number(port))) !== "silent") throw error;
    throw new Error(
        `PostgreSQL's container runs, but port ${port} on this machine takes connections and never passes them on: the container runtime's port forwarding is broken. Restart the runtime (OrbStack: \`orb restart\`) and run the tests again.`,
        { cause: error },
    );
}

/**
 * Applies the migrations to the template database, again while the server cannot be reached yet (Prisma's P1001): a
 * container runtime on macOS forwards the server's port a moment after the server is ready, and later still under
 * load.
 */
async function migrate(url: string) {
    for (let attempt = 1; ; attempt++) {
        try {
            execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
                env: { ...process.env, DATABASE_URL: url },
                stdio: "pipe",
            });
            return;
        } catch (error) {
            if (!String(error).includes("P1001")) throw error;
            if (attempt === 5) return failUnreachable(url, error);
            await delay(2_000);
        }
    }
}

/**
 * Starts one PostgreSQL 18 server per integration project and applies the migrations to a
 * template database once, so tests see the same constraints and indexes as production.
 * `createPrismaTestContext` copies the template into a database per file.
 */
export default async function setup(project: TestProject) {
    const postgres = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
        .withDatabase("fastploy_template")
        .withUsername("fastploy")
        .withPassword("fastploy-test")
        // Every spec file's client pools up to 10 connections, and the files share this server in parallel: the
        // default 100 ran out ("too many clients already") once a CI runner ran more than nine files at once.
        // Test data never needs to survive a crash, so commits skip the disk flushes that made database tests on the
        // CI runner's virtual disk ten times slower than on a laptop, and its data lives in memory.
        .withCommand([
            "postgres",
            "-c",
            "max_connections=500",
            "-c",
            "fsync=off",
            "-c",
            "synchronous_commit=off",
            "-c",
            "full_page_writes=off",
        ])
        .withTmpFs({ "/var/lib/postgresql": "rw" })
        .withLabels(testContainerOwnerLabels())
        .start();
    const url = await pinDockerHost(postgres.getConnectionUri());
    await migrate(url);
    project.provide("postgresTemplateUrl", url);
    return () => stopTestContainer(postgres);
}

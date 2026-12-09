import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, open, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { POSTGRES_TEST_IMAGE } from "@/__tests__/postgres-global-setup";
import { pinDockerHost } from "@/__tests__/testcontainers-network.utils";
import { POSTGRES_CATALOG_EXTENSIONS, POSTGRES_MAJORS } from "@/shared/postgres/postgres-catalog";

export const ROOT = path.resolve(__dirname, "../..");
export const OUTPUT_DIR = path.join(ROOT, "e2e/.output");
const MAILPIT_IMAGE = "axllent/mailpit:v1.34.0@sha256:23a2ef85bc50853ab3093645d1d64679afd8887e89da5e48a88940c172591a4e";
const STARTUP_TIMEOUT_MS = 120_000;

/** Where the running environment is, for the test workers. Set by global setup, read by the fixtures. */
export const ENV_BASE_URL = "FP_E2E_BASE_URL";
export const ENV_DATABASE_URL = "FP_E2E_DATABASE_URL";
export const ENV_MAILPIT_URL = "FP_E2E_MAILPIT_URL";
export const ENV_SEED = "FP_E2E_SEED";

export type RunningEnvironment = {
    baseURL: string;
    databaseUrl: string;
    mailpitUrl: string;
    stop: () => Promise<void>;
};

async function freePort(): Promise<number> {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    server.close();
    if (!address || typeof address === "string") throw new Error("Couldn't find a free port.");
    return address.port;
}

/** PostgreSQL in memory with commits that skip the disk, as the integration tests run it. */
function startPostgres() {
    return new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
        .withDatabase("fastploy")
        .withUsername("fastploy")
        .withPassword("fastploy-e2e")
        .withCommand(["postgres", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"])
        .withTmpFs({ "/var/lib/postgresql": "rw" })
        .start();
}

/** An SMTP server that keeps every email and serves them over HTTP, so tests open the links Fastploy sends. */
function startMailpit() {
    return new GenericContainer(MAILPIT_IMAGE)
        .withExposedPorts(1025, 8025)
        .withWaitStrategy(Wait.forHttp("/readyz", 8025))
        .start();
}

function assertBuilt() {
    if (existsSync(path.join(ROOT, "dist/main.mjs")) && existsSync(path.join(ROOT, "dist/web/index.html"))) return;
    throw new Error("No production build found. Run `yarn e2e`, which builds first, or `yarn build`.");
}

/**
 * The settings production refuses to start without, pointed at nothing real: Compute, the Agent gateway and Zeeli
 * Vault are loopback ports nothing listens on, and the preloaded stub refuses every other outbound
 * request, so no test reaches Cloudflare, GitHub or another service on the internet.
 */
async function serverEnvironment(
    port: number,
    databaseUrl: string,
    smtpPort: number,
    encryptionKey: string,
): Promise<NodeJS.ProcessEnv> {
    const secretsDir = path.join(OUTPUT_DIR, "secrets");
    await mkdir(secretsDir, { recursive: true, mode: 0o700 });
    const cloudflareTokenFile = path.join(secretsDir, "cloudflare-dns-token");
    await writeFile(cloudflareTokenFile, `e2e-${randomBytes(24).toString("hex")}`, { mode: 0o600 });
    await chmod(cloudflareTokenFile, 0o600);
    const publicUrl = `http://127.0.0.1:${port}`;
    return {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TZ: "UTC",
        NODE_ENV: "production",
        NODE_OPTIONS: `--import=${path.join(ROOT, "e2e/support/outbound-network-stub.mjs")}`,
        PORT: String(port),
        PUBLIC_URL: publicUrl,
        DATABASE_URL: databaseUrl,
        BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
        FP_ENCRYPTION_KEY: encryptionKey,
        FP_AGENT_GATEWAY_KEY: randomBytes(32).toString("hex"),
        FP_START_AGENT_GATEWAY: "false",
        FP_PLATFORM_DOMAIN: "apps.fastploy.test",
        FP_CLOUDFLARE_ZONE_ID: "0".repeat(32),
        FP_CLOUDFLARE_DNS_API_TOKEN_FILE: cloudflareTokenFile,
        FP_BACKUP_RUNNER_IMAGE: `registry.fastploy.test/backup-runner@sha256:${"0".repeat(64)}`,
        FP_POSTGRES_IMAGES: testPostgresImages(),
        FP_SMTP_URL: `smtp://127.0.0.1:${smtpPort}`,
        FP_EMAIL_FROM: "Fastploy <noreply@fastploy.test>",
        FP_ZEELI_VAULT_URL: "http://127.0.0.1:9",
        // Production requires a dead-man check; the outbound stub answers its pings without leaving the machine.
        FP_DEAD_MAN_URL: "https://dead-man.fastploy.test/ping",
        FP_STORAGE_ROOT: path.join(OUTPUT_DIR, "storage"),
    };
}

const preload = (file: string) => `--import=${path.join(ROOT, "e2e/support", file)}`;

/** Starts `dist/main.mjs` in one role, logging to `<role>.log`. */
async function startRole(role: "migrate" | "api" | "worker", env: NodeJS.ProcessEnv) {
    const logFile = path.join(OUTPUT_DIR, `${role}.log`);
    const log = await open(logFile, "w");
    // The worker must run without Socket.IO, as production's worker container does.
    const guard = role === "worker" ? ` ${preload("worker-without-socket-io.mjs")}` : "";
    const child = spawn(process.execPath, ["dist/main.mjs"], {
        cwd: ROOT,
        env: { ...env, FP_ROLE: role, NODE_OPTIONS: `${env.NODE_OPTIONS}${guard}` },
        stdio: ["ignore", log.fd, log.fd],
    });
    return {
        child,
        logFile,
        stop: async () => {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGTERM");
                await once(child, "exit");
            }
            await log.close();
        },
    };
}

type RunningRole = Awaited<ReturnType<typeof startRole>>;

/** Runs the one-shot migrate step, as production does before it starts the API and the worker. */
async function migrateOnce(env: NodeJS.ProcessEnv) {
    const migrate = await startRole("migrate", env);
    const [code] = await once(migrate.child, "exit");
    await migrate.stop();
    if (code !== 0) throw new Error(`The migrate step exited with ${code}; see ${migrate.logFile}.`);
}

async function waitForServer(baseURL: string, roles: RunningRole[]) {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const exited = roles.find(({ child }) => child.exitCode !== null);
        if (exited) throw new Error(`Fastploy exited during startup; see ${exited.logFile}.`);
        // Ready once pages render and the worker has started: /api/health waits for the worker's first heartbeat,
        // which the operator console's Compute status reads.
        const [page, health] = await Promise.all([
            fetch(`${baseURL}/auth`).catch(() => undefined),
            fetch(`${baseURL}/api/health`).catch(() => undefined),
        ]);
        if (page?.ok && health?.ok) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Fastploy didn't answer within ${STARTUP_TIMEOUT_MS / 1000} s; see ${OUTPUT_DIR}/api.log.`);
}

/**
 * Starts Fastploy as production runs it: the migrate step once, then the API and the worker as two processes, which
 * reach each other only through PostgreSQL.
 */
async function startServer(env: NodeJS.ProcessEnv, baseURL: string) {
    await migrateOnce(env);
    const roles = await Promise.all([startRole("api", env), startRole("worker", env)]);
    const stop = async () => {
        await Promise.all(roles.map((role) => role.stop()));
    };
    try {
        await waitForServer(baseURL, roles);
    } catch (error) {
        for (const { child } of roles) child.kill("SIGKILL");
        await stop();
        throw error;
    }
    return stop;
}

function migrate(databaseUrl: string) {
    execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: "pipe",
    });
}

/**
 * Starts the production build of Fastploy against a throwaway PostgreSQL and Mailpit. `seed` runs after the
 * migrations and before the server starts, so no page has cached anything yet.
 */
export async function startEnvironment(seed: (databaseUrl: string) => Promise<void>): Promise<RunningEnvironment> {
    assertBuilt();
    await mkdir(OUTPUT_DIR, { recursive: true });
    let postgres: StartedPostgreSqlContainer | undefined;
    let mailpit: StartedTestContainer | undefined;
    const stopContainers = async () => {
        await Promise.all([postgres?.stop(), mailpit?.stop()]);
    };
    try {
        [postgres, mailpit] = await Promise.all([startPostgres(), startMailpit()]);
        const databaseUrl = await pinDockerHost(postgres.getConnectionUri());
        migrate(databaseUrl);
        // The seed encrypts its secrets with the key the server then decrypts them with.
        const encryptionKey = randomBytes(32).toString("hex");
        process.env.FP_ENCRYPTION_KEY = encryptionKey;
        await seed(databaseUrl);
        const port = await freePort();
        const baseURL = `http://127.0.0.1:${port}`;
        const mailHost = await pinDockerHost(mailpit.getHost());
        const env = await serverEnvironment(port, databaseUrl, mailpit.getMappedPort(1025), encryptionKey);
        const stopServer = await startServer(env, baseURL);
        return {
            baseURL,
            databaseUrl,
            mailpitUrl: `http://${mailHost}:${mailpit.getMappedPort(8025)}`,
            stop: async () => {
                await stopServer();
                await stopContainers();
            },
        };
    } catch (error) {
        await stopContainers();
        throw error;
    }
}

/** FP_POSTGRES_IMAGES naming every base and extension image by a digest no registry holds: no e2e flow pulls one. */
function testPostgresImages() {
    const image = `ghcr.io/fastploy/postgres@sha256:${"0".repeat(64)}`;
    return POSTGRES_MAJORS.flatMap((major) => [
        `${major}=${image}`,
        ...POSTGRES_CATALOG_EXTENSIONS.map(({ name }) => `${major}/${name}=${image}`),
    ]).join(",");
}

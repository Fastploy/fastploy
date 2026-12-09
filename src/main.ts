import "@/server/config/runtime-env";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import userService from "@/server/auth/user.service";
import {
    type ProcessRole,
    processRole,
    resolveDatabaseUrl,
    validatePlatformConfig,
} from "@/server/config/platform-config";
import { PlatformDomainConfigUtils } from "@/server/domains/platform-domain-config.utils";
import encryptionKeyRotationService from "@/server/platform/encryption-key-rotation.service";
import controlPlaneRestoreService from "@/server/runtime/control-plane-restore.service";
import { closeHttpServer } from "@/server/utils/http-headers.utils";
import { exitAfterLogs, logAsJson, relayChildLines } from "@/server/utils/json-log.utils";
import { FancyConsoleUtils } from "@/shared/utils/fancy-console.utils";
import { runWorker } from "@/worker/main";

const port = parseInt(process.env.PORT || "3851", 10);
const role = processRole();
let activeServer: import("node:http").Server | undefined;
/** How long open connections, such as a log stream or a database tunnel, get to end on shutdown. */
const SHUTDOWN_DRAIN_MS = 5_000;
let stopApi = () => {};
let agentGateway: ChildProcess | undefined;
let stopWorker = async () => {};
let shuttingDown = false;
const dev = process.env.NODE_ENV !== "production";
if (dev && !process.env.PUBLIC_URL) {
    process.env.PUBLIC_URL = `http://localhost:${port}`;
}
// Better Auth reads this itself; it is always the public origin, never configured on its own.
process.env.BETTER_AUTH_URL = process.env.PUBLIC_URL;
process.env.DATABASE_URL = resolveDatabaseUrl();

// Development keeps plain text.
if (process.env.FP_LOG_FORMAT === "json") logAsJson(role);
console.log(`NODE_ENV=${process.env.NODE_ENV} FP_ROLE=${role}`);

/**
 * Fastploy runs one hosted platform, so its own domain and Cloudflare zone are part of the service.
 * Every hostname and HTTPS certificate depends on them; production refuses to start without them.
 */
async function assertPlatformConfiguration() {
    if (!dev) validatePlatformConfig();
    const notice = await PlatformDomainConfigUtils.checkAtStartup({ production: !dev });
    if (notice) console.warn(notice);
}

async function migrate() {
    if (process.env.NODE_ENV === "production") {
        console.log("Running db migration...");
        const { stdout, stderr } = await promisify(execFile)("./node_modules/.bin/prisma", ["migrate", "deploy"]);
        // One record per line: Docker splits a log line longer than 16 KB, which the whole output passes.
        for (const line of stdout.split("\n").filter(Boolean)) console.log(line);
        for (const line of stderr.split("\n").filter(Boolean)) console.error(line);
    }
    // A database restored from an earlier point holds every Compute until its Agents reported.
    await controlPlaneRestoreService.detect();
    await encryptionKeyRotationService.encryptFormerPlaintext();
    await userService.seedDevelopmentAccount();
}

async function startApi() {
    const [{ createHost }, { default: socketIoServer }, { default: databaseTunnel }] = await Promise.all([
        import("@/api/host/server"),
        import("@/api/socket-io"),
        import("@/api/v1/app/tunnel/database-tunnel"),
    ]);
    startAgentGateway();
    const app = await createHost({ dev });
    socketIoServer.initialize(app.server);
    databaseTunnel.attach(app.server);
    activeServer = app.server;
    stopApi = () => socketIoServer.shutdown();
    await app.listen({ port, host: "::" });
    console.log(`> Server listening at http://localhost:${port} as ${dev ? "development" : process.env.NODE_ENV}`);
}

async function endMigration() {
    console.log("Database migrated.");
    await exitAfterLogs(0);
}

/** The API does not wait for it. */
async function startWorker() {
    stopWorker = runWorker({ exitOnLoss: role === "worker" });
}

const ROLE_STEPS: Record<ProcessRole, (() => Promise<void>)[]> = {
    all: [migrate, startWorker, startApi],
    migrate: [migrate, endMigration],
    worker: [startWorker],
    api: [startApi],
};

async function start() {
    // A banner reads as one record per line in JSON logs.
    if (process.env.FP_LOG_FORMAT !== "json") FancyConsoleUtils.printFastploy();
    await assertPlatformConfiguration();
    for (const step of ROLE_STEPS[role]) await step();
}

void start().catch(async (error: unknown) => {
    console.error("Fastploy startup failed:", error instanceof Error ? error.message : String(error));
    try {
        await shutdown("STARTUP_FAILED");
    } finally {
        await exitAfterLogs(1);
    }
});

function startAgentGateway() {
    // The gateway is a managed child so hot reload must wait for both listener ports to close.
    if (process.env.FP_START_AGENT_GATEWAY === "false") {
        console.warn("The Agent gateway is off (FP_START_AGENT_GATEWAY=false): no Server can connect to this server.");
        return;
    }
    const binary = process.env.FP_AGENT_GATEWAY_BINARY;
    if (!binary) throw new Error("FP_AGENT_GATEWAY_BINARY is required when the Agent gateway is enabled.");
    agentGateway = spawnAgentGateway(binary);
    agentGateway.once("error", (error) => {
        console.error("Failed to start Agent gateway:", error);
        if (!shuttingDown) void shutdown("AGENT_GATEWAY_ERROR").finally(() => process.exit(1));
    });
    agentGateway.once("exit", (code, signal) => {
        agentGateway = undefined;
        if (!shuttingDown) {
            console.error(`Agent gateway stopped unexpectedly with ${code ?? signal}.`);
            void shutdown("AGENT_GATEWAY_EXIT").finally(() => process.exit(1));
        }
    });
}

/** With JSON logs, its text lines go through this process's console, so they come out as JSON too. */
function spawnAgentGateway(binary: string) {
    const relay = process.env.FP_LOG_FORMAT === "json";
    const output = relay ? "pipe" : "inherit";
    const gateway = spawn(binary, [], {
        cwd: process.cwd(),
        env: { ...process.env, FP_AGENT_GATEWAY_PARENT_PIPE: "true" },
        stdio: ["pipe", output, output],
    });
    if (relay) relayAgentGatewayLines(gateway);
    return gateway;
}

function relayAgentGatewayLines(gateway: ChildProcess) {
    for (const output of [gateway.stdout, gateway.stderr]) if (output) relayChildLines(output, "Agent gateway");
}

function isRunning(child: ChildProcess | undefined): child is ChildProcess {
    return child?.exitCode === null && child.signalCode === null;
}

async function stopChildProcess(child: ChildProcess | undefined) {
    if (!isRunning(child)) return;
    const exited = (timeoutMs: number) =>
        once(child, "exit", { signal: AbortSignal.timeout(timeoutMs) }).then(
            () => true,
            () => false,
        );
    if (child.kill("SIGTERM") && (await exited(5_000))) return;
    child.kill("SIGKILL");
    await exited(2_000);
}

async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down Fastploy.`);
    // The gateway goes first: nothing below may keep it from its SIGTERM.
    const gatewayToStop = agentGateway;
    agentGateway = undefined;
    await stopChildProcess(gatewayToStop);
    await stopWorker();
    stopApi();
    if (activeServer) await closeHttpServer(activeServer, SHUTDOWN_DRAIN_MS);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
        void shutdown(signal).finally(() => process.exit(0));
    });
}

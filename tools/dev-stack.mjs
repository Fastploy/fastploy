import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { captureProcessOutput } from "./process-output.mjs";
import { projectRoot, requireEnvironment } from "./root-env.mjs";
import { generatedSecrets } from "./setup-dev-env.mjs";

const runtimeDirectory = path.join(projectRoot, ".fastploy", "dev-stack");
const pidFile = path.join(runtimeDirectory, "app.pid");
const stopRequestFile = path.join(runtimeDirectory, "stop-requested");
// dev:local's own secrets, used where Zeeli Vault is not. .dev/ is ignored by Git.
const localSecretsFile = path.join(projectRoot, ".dev", "local.env");
// One developer's own settings, such as their tunnel and hostname. Ignored by Git.
const developerSettingsFile = path.join(projectRoot, ".env.development.local");
const dockerBuildCompose = ["compose", "-f", "compose.yml", "-f", "tools/compose.build.yml", "--profile", "build"];

export function dockerDatabaseUrl(environment) {
    requireEnvironment(environment, ["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"]);
    return `postgresql://${encodeURIComponent(environment.POSTGRES_USER)}:${encodeURIComponent(environment.POSTGRES_PASSWORD)}@postgres:5432/${encodeURIComponent(environment.POSTGRES_DB)}?schema=public`;
}

export function isFastployListener({ command, cwd }) {
    return cwd === projectRoot && /(?:^|\/)(?:node|fastploy-agent-gateway)$/.test(command.trim());
}

export function dockerKnownHosts(environment, { readFile = readFileSync, exists = existsSync } = {}) {
    const configured = environment.FP_GIT_SSH_KNOWN_HOSTS_FILE?.trim();
    const source = configured ? path.resolve(projectRoot, configured) : path.join(homedir(), ".ssh", "known_hosts");
    if (!configured && !exists(source)) return "";
    try {
        return readFile(source, "utf8");
    } catch {
        throw new Error("SSH known_hosts could not be read. Check FP_GIT_SSH_KNOWN_HOSTS_FILE.");
    }
}

/** The host path is relative to the repository; Compose hands the contents to the container as a secret. */
export function dockerCloudflareDnsToken(environment, { readFile = readFileSync } = {}) {
    requireEnvironment(environment, ["FP_CLOUDFLARE_DNS_API_TOKEN_FILE"]);
    try {
        return readFile(path.resolve(projectRoot, environment.FP_CLOUDFLARE_DNS_API_TOKEN_FILE), "utf8");
    } catch {
        throw new Error("The Cloudflare DNS API token could not be read. Check FP_CLOUDFLARE_DNS_API_TOKEN_FILE.");
    }
}

async function startDockerBuild(environment) {
    const dockerEnv = {
        ...environment,
        FP_DOCKER_DATABASE_URL: dockerDatabaseUrl(environment),
        FP_DOCKER_CLOUDFLARE_DNS_API_TOKEN: dockerCloudflareDnsToken(environment),
    };
    validateDevelopmentEnvironment({
        ...dockerEnv,
        DATABASE_URL: dockerEnv.FP_DOCKER_DATABASE_URL,
        FP_AGENT_GATEWAY_BINARY: "/usr/local/bin/fastploy-agent-gateway",
        FP_SEED_DEVELOPMENT_ACCOUNT: "false",
    });
    const knownHosts = dockerKnownHosts(environment);
    console.log("Building Fastploy and supporting images in Docker...");
    await run("docker", [...dockerBuildCompose, "build"], { env: dockerEnv });
    console.log("Copying trusted SSH hosts into Docker storage...");
    await run("docker", [...dockerBuildCompose, "run", "--rm", "--no-deps", "-T", "fastploy-config-init"], {
        env: dockerEnv,
        input: knownHosts,
    });
    await stopManagedServer();
    await run("docker", ["compose", "--profile", "build", "stop", "fastploy"], { env: dockerEnv });
    await Promise.all([
        stopPortListener(environment.PORT || "3851"),
        stopPortListener("3850"),
        stopPortListener(internalGatewayPort(environment)),
    ]);
    console.log("Starting the complete Docker stack and waiting for health checks...");
    await run("docker", [...dockerBuildCompose, "up", "-d", "--wait", "--wait-timeout", "300"], { env: dockerEnv });
    console.log(`Docker stack ready: ${environment.PUBLIC_URL} (local gateway: http://127.0.0.1:3850).`);
    console.log("Logs: yarn dev:stack:logs. Stop: yarn dev:stop. Rebuild after code changes: yarn dev:build.");
}

/**
 * Generates the secrets `yarn dev:setup` would store in Zeeli Vault into `file`, mode 0600, once: later runs keep
 * every value, so the local database stays readable and the development account keeps its password. Returns the
 * names it generated, never a value.
 */
export function ensureLocalSecrets(file = localSecretsFile) {
    const stored = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
    const missing = generatedSecrets.filter((name) => !stored[name]);
    if (missing.length === 0) return missing;
    const values = { ...stored };
    for (const name of missing) values[name] = randomBytes(32).toString("base64url");
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lines = Object.entries(values).map(([name, value]) => `${name}=${value}`);
    writeFileSync(file, `# Generated by yarn dev:local for this machine only.\n${lines.join("\n")}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    return missing;
}

/**
 * The developer's own settings. They win over Zeeli Vault, whose development environment the whole team shares, so
 * each developer can run their own tunnel and hostname.
 */
export function developerOverrides(file = developerSettingsFile) {
    return existsSync(file) ? { ...parseEnv(readFileSync(file, "utf8")) } : {};
}

/**
 * dev:local serves the UI and API on loopback: no tunnel, so no public URL, and no Agent gateway, because no Server
 * can reach this machine. A developer's own values win.
 */
export function localDefaults(environment) {
    const defaults = {};
    if (!environment.PUBLIC_URL) defaults.PUBLIC_URL = `http://localhost:${environment.PORT || "3851"}`;
    if (!environment.FP_START_AGENT_GATEWAY) defaults.FP_START_AGENT_GATEWAY = "false";
    return defaults;
}

/** PostgreSQL in Docker and the server with hot reload; no Zeeli Vault, Compute or Cloudflare. */
async function startLocal(environment) {
    requireEnvironment(environment, ["POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "DATABASE_URL"]);
    await stopManagedServer();
    await stopPortListener(environment.PORT || "3851");
    console.log("Starting PostgreSQL...");
    await run("docker", ["compose", "up", "-d", "--build", "--wait", "--wait-timeout", "180", "postgres"], {
        env: environment,
    });
    // Yarn runs no install scripts here, so the Prisma client may predate the schema.
    await run("yarn", ["prisma-generate"], { env: environment });
    await migrateDatabase(environment);
    console.log(`Starting Fastploy without Compute or Cloudflare on ${environment.PUBLIC_URL}.`);
    if (await launchDevelopmentServer(environment)) {
        await run("docker", ["compose", "stop", "postgres"], { env: environment });
    }
}

export function isExpectedServerExit({ code, externalStopRequested, shutdownRequested, signal }) {
    return code === 0 || externalStopRequested || shutdownRequested || signal === "SIGINT" || signal === "SIGTERM";
}

export function internalGatewayPort(environment) {
    const url = new URL(environment.FP_AGENT_GATEWAY_INTERNAL_URL || "http://127.0.0.1:3901");
    return url.port || (url.protocol === "https:" ? "443" : "80");
}

export function run(command, args, { allowFailure = false, capture = false, env, input } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: projectRoot,
            env: env ?? process.env,
            stdio:
                input !== undefined
                    ? ["pipe", capture ? "pipe" : "inherit", capture ? "pipe" : "inherit"]
                    : capture
                      ? ["ignore", "pipe", "pipe"]
                      : "inherit",
        });
        const output = captureProcessOutput(child);
        child.on("error", reject);
        if (input !== undefined) {
            child.stdin.on("error", reject);
            child.stdin.end(input);
        }
        child.on("close", (code, signal) => {
            if (code === 0 || allowFailure) {
                resolve({ child, code, signal, ...output });
                return;
            }
            reject(new Error(`${command} ${args.join(" ")} failed with exit code ${code ?? signal}`));
        });
    });
}

export function validateDevelopmentEnvironment(environment) {
    requireEnvironment(environment, [
        "POSTGRES_DB",
        "POSTGRES_USER",
        "POSTGRES_PASSWORD",
        "POSTGRES_PORT",
        "DATABASE_URL",
        "BETTER_AUTH_SECRET",
        "FP_ENCRYPTION_KEY",
        "FP_AGENT_GATEWAY_KEY",
        "FP_AGENT_GATEWAY_BINARY",
        "PUBLIC_URL",
        "CLOUDFLARE_TUNNEL_TOKEN",
    ]);
    const placeholders = [
        "POSTGRES_PASSWORD",
        "BETTER_AUTH_SECRET",
        "FP_ENCRYPTION_KEY",
        "FP_AGENT_GATEWAY_KEY",
        "CLOUDFLARE_TUNNEL_TOKEN",
    ].filter((key) => /replace-with|add_a_|add_the_/i.test(environment[key]));
    if (placeholders.length > 0) {
        throw new Error(`Replace placeholder values in Zeeli Vault: ${placeholders.join(", ")}`);
    }
    if (environment.FP_SEED_DEVELOPMENT_ACCOUNT === "true") {
        requireEnvironment(environment, ["FP_DEV_ACCOUNT_EMAIL", "FP_DEV_ACCOUNT_PASSWORD"]);
        if (environment.FP_DEV_ACCOUNT_PASSWORD.length < 12) {
            throw new Error("FP_DEV_ACCOUNT_PASSWORD must contain at least 12 characters.");
        }
        requireEnvironment(environment, ["FP_PLATFORM_BOOTSTRAP_TOKEN"]);
        if (environment.FP_PLATFORM_BOOTSTRAP_TOKEN.length < 32) {
            throw new Error("FP_PLATFORM_BOOTSTRAP_TOKEN must contain at least 32 characters.");
        }
    }
}

async function startInfrastructure(environment) {
    console.log("Starting PostgreSQL and Cloudflare Tunnel...");
    await run(
        "docker",
        ["compose", "up", "-d", "--build", "--wait", "--wait-timeout", "180", "postgres", "cloudflared"],
        {
            env: environment,
        },
    );
}

async function buildAgent() {
    console.log("Building pinned Agent artifacts...");
    await run("node", ["tools/build-agent.mjs"]);
}

async function migrateDatabase(environment) {
    console.log("Applying Prisma migrations...");
    await run("yarn", ["prisma-deploy"], { env: environment });
}

async function launchDevelopmentServer(environment) {
    mkdirSync(runtimeDirectory, { recursive: true });
    rmSync(stopRequestFile, { force: true });
    console.log("Starting Fastploy with frontend and backend hot reload...");
    const child = spawn("yarn", ["dev:watch"], {
        cwd: projectRoot,
        detached: true,
        env: environment,
        stdio: "inherit",
    });
    writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });

    let shutdownRequested = false;
    const forwardSignal = (signal) => {
        shutdownRequested = true;
        try {
            process.kill(-child.pid, signal);
        } catch (error) {
            if (error.code !== "ESRCH") throw error;
        }
    };
    process.once("SIGINT", () => forwardSignal("SIGINT"));
    process.once("SIGTERM", () => forwardSignal("SIGTERM"));

    await new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("exit", (code, signal) => {
            const externalStopRequested = existsSync(stopRequestFile);
            rmSync(pidFile, { force: true });
            rmSync(stopRequestFile, { force: true });
            if (isExpectedServerExit({ code, externalStopRequested, shutdownRequested, signal })) {
                resolve();
                return;
            }
            reject(new Error(`Fastploy development server stopped with ${code ?? signal}`));
        });
    });
    return shutdownRequested;
}

function processExists(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function waitForProcessExit(pid, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (processExists(pid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return !processExists(pid);
}

// Returns the recorded pid when that process is still running.
function runningPidFromFile(file) {
    const pid = Number.parseInt(readFileSync(file, "utf8"), 10);
    return Number.isInteger(pid) && processExists(pid) ? pid : undefined;
}

// Sends SIGTERM to a pid or negative process group, escalating to SIGKILL after the grace period.
export async function terminateProcess(target, pid) {
    try {
        process.kill(target, "SIGTERM");
    } catch (error) {
        if (error.code !== "ESRCH") throw error;
    }
    if (!(await waitForProcessExit(pid))) process.kill(target, "SIGKILL");
}

async function stopManagedServer() {
    if (!existsSync(pidFile)) return;
    const pid = runningPidFromFile(pidFile);
    if (pid) {
        console.log("Stopping Fastploy development server...");
        writeFileSync(stopRequestFile, `${Date.now()}\n`, { mode: 0o600 });
        await terminateProcess(-pid, pid);
    }
    rmSync(pidFile, { force: true });
    rmSync(stopRequestFile, { force: true });
}

export function lsofWorkingDirectory(output) {
    return output
        .split(/\r?\n/)
        .find((line) => line.startsWith("n"))
        ?.slice(1);
}

async function stopListenerProcess(port, pid) {
    if (!processExists(pid)) return;
    const [command, directory] = await Promise.all([
        run("ps", ["-p", String(pid), "-o", "comm="], { allowFailure: true, capture: true }),
        run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { allowFailure: true, capture: true }),
    ]);
    if (!processExists(pid)) return;
    if (!isFastployListener({ command: command.stdout, cwd: lsofWorkingDirectory(directory.stdout) })) {
        throw new Error(
            `Port ${port} is occupied by process ${pid} outside this Fastploy server. Stop it before retrying.`,
        );
    }
    console.log(`Stopping remaining process ${pid} on port ${port}...`);
    await terminateProcess(pid, pid);
}

async function stopPortListener(port) {
    const result = await run("lsof", [`-tiTCP:${port}`, "-sTCP:LISTEN"], { allowFailure: true, capture: true });
    for (const value of result.stdout.split(/\s+/).filter(Boolean)) {
        const pid = Number.parseInt(value, 10);
        if (Number.isInteger(pid)) await stopListenerProcess(port, pid);
    }
}

async function stopInfrastructure(environment) {
    console.log("Stopping Fastploy Docker services...");
    await run("docker", ["compose", "--profile", "build", "stop"], { env: environment });
}

async function resetDevelopmentState(environment) {
    await stopStack(environment);
    console.log("Deleting Fastploy app storage and PostgreSQL volumes...");
    await run("docker", ["compose", "--profile", "build", "down", "--volumes", "--remove-orphans"], {
        env: environment,
    });

    const generatedPaths = [
        path.join(projectRoot, "node_modules", ".vite"),
        path.join(projectRoot, ".fastploy", "agent"),
        path.join(projectRoot, ".fastploy", "dev-stack"),
    ];
    for (const generatedPath of generatedPaths) rmSync(generatedPath, { force: true, recursive: true });
    console.log("Fastploy development state reset. Preserved Zeeli Vault settings, source files, and remote Servers.");
}

async function verifyStopped(environment) {
    const port = environment.PORT || "3851";
    const gatewayPort = internalGatewayPort(environment);
    const [listener, gatewayListener, internalGatewayListener, compose] = await Promise.all([
        run("lsof", [`-tiTCP:${port}`, "-sTCP:LISTEN"], { allowFailure: true, capture: true }),
        run("lsof", ["-tiTCP:3850", "-sTCP:LISTEN"], { allowFailure: true, capture: true }),
        run("lsof", [`-tiTCP:${gatewayPort}`, "-sTCP:LISTEN"], { allowFailure: true, capture: true }),
        run("docker", ["compose", "--profile", "build", "ps", "--status", "running", "--services"], {
            allowFailure: true,
            capture: true,
            env: environment,
        }),
    ]);
    const failures = [
        [listener, `port ${port} is still in use`],
        [gatewayListener, "Agent gateway port 3850 is still in use"],
        [internalGatewayListener, `Agent gateway port ${gatewayPort} is still in use`],
        [compose, `Compose services still running: ${compose.stdout.trim()}`],
    ]
        .filter(([result]) => result.stdout.trim())
        .map(([, failure]) => failure);
    if (failures.length > 0) throw new Error(failures.join("; "));
    console.log("Fastploy server, Agent gateway, and Docker infrastructure are stopped.");
}

async function startStack(environment) {
    validateDevelopmentEnvironment(environment);
    // A terminal or host crash can orphan the watcher or the Agent gateway. Reclaim only Fastploy-owned listeners
    // before starting a new stack.
    await stopManagedServer();
    await run("docker", ["compose", "--profile", "build", "stop", "fastploy"], { env: environment });
    await Promise.all([
        stopPortListener(environment.PORT || "3851"),
        stopPortListener("3850"),
        stopPortListener(internalGatewayPort(environment)),
    ]);
    await buildAgent();
    try {
        await startInfrastructure(environment);
        await migrateDatabase(environment);
    } catch (error) {
        await stopInfrastructure(environment);
        throw error;
    }
    const shutdownRequested = await launchDevelopmentServer(environment);
    if (shutdownRequested) {
        await stopInfrastructure(environment);
        await verifyStopped(environment);
    }
}

async function stopStack(environment) {
    await stopManagedServer();
    await stopInfrastructure(environment);
    await Promise.all([
        stopPortListener(environment.PORT || "3851"),
        stopPortListener("3850"),
        stopPortListener(internalGatewayPort(environment)),
    ]);
    await verifyStopped(environment);
}

const commands = {
    build: startDockerBuild,
    start: startStack,
    local: startLocal,
    infra: async (environment) => {
        validateDevelopmentEnvironment(environment);
        await startInfrastructure(environment);
    },
    migrate: async (environment) => {
        requireEnvironment(environment, ["DATABASE_URL"]);
        await migrateDatabase(environment);
    },
    logs: (environment) => run("docker", ["compose", "--profile", "build", "logs", "--follow"], { env: environment }),
    stop: stopStack,
    reset: resetDevelopmentState,
};

async function main() {
    const command = process.argv[2];
    if (!Object.hasOwn(commands, command)) {
        throw new Error("Usage: node tools/dev-stack.mjs <build|start|local|infra|migrate|logs|reset|stop>");
    }
    Object.assign(process.env, developerOverrides());
    if (command === "local") {
        const generated = ensureLocalSecrets();
        if (generated.length > 0) console.log(`Generated ${generated.join(", ")} in .dev/local.env.`);
        Object.assign(process.env, localDefaults(process.env));
        process.loadEnvFile(localSecretsFile);
    }
    // Committed constants fill only what Zeeli Vault and the shell left unset; child processes inherit them.
    process.loadEnvFile(path.join(projectRoot, ".env.development"));
    await commands[command](process.env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(`error: ${error.message}`);
        process.exit(1);
    });
}

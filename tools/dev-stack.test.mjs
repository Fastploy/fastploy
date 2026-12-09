import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { test } from "vitest";
import { parse as parseYaml } from "yaml";
import {
    developerOverrides,
    dockerCloudflareDnsToken,
    dockerDatabaseUrl,
    dockerKnownHosts,
    ensureLocalSecrets,
    internalGatewayPort,
    isExpectedServerExit,
    isFastployListener,
    localDefaults,
    lsofWorkingDirectory,
    run,
    terminateProcess,
    validateDevelopmentEnvironment,
} from "./dev-stack.mjs";
import { projectRoot } from "./root-env.mjs";
import { generatedSecrets } from "./setup-dev-env.mjs";

test("Docker copies configured known hosts verbatim without relying on a host bind mount", () => {
    const content = "# Trusted keys\nexample.com ssh-ed25519 AAAAtest\n";
    assert.equal(
        dockerKnownHosts(
            { FP_GIT_SSH_KNOWN_HOSTS_FILE: ".dev/known_hosts" },
            {
                readFile: (file) => {
                    assert.equal(file, `${projectRoot}/.dev/known_hosts`);
                    return content;
                },
            },
        ),
        content,
    );
});

test("Docker permits missing default known hosts but never ignores an unreadable configured file", () => {
    const filesystem = {
        exists: () => false,
        readFile: () => {
            throw new Error("private path detail");
        },
    };
    assert.equal(dockerKnownHosts({}, filesystem), "");
    assert.throws(
        () => dockerKnownHosts({ FP_GIT_SSH_KNOWN_HOSTS_FILE: "missing" }, filesystem),
        /SSH known_hosts could not be read/,
    );
});

test("Docker SSH configuration uses a read-only named volume and an explicit isolated initializer", async () => {
    const config = parseYaml(await readFile(new URL("../compose.yml", import.meta.url), "utf8"));
    const app = config.services.fastploy;
    assert.equal(app.environment.FP_GIT_SSH_KNOWN_HOSTS_FILE, "/app/dev-config/known_hosts");
    assert.deepEqual(
        app.volumes.find((volume) => volume.source === "fastploy-config"),
        {
            type: "volume",
            source: "fastploy-config",
            target: "/app/dev-config",
            read_only: true,
        },
    );
    assert.equal(
        app.volumes.some((volume) => volume.type === "bind"),
        false,
    );
    assert.deepEqual(config.services["fastploy-config-init"].profiles, ["config"]);
    assert.equal(config.services["fastploy-config-init"].network_mode, "none");
});

test("Docker app reads the Cloudflare DNS token from a secret only its own user can read", async () => {
    const config = parseYaml(await readFile(new URL("../compose.yml", import.meta.url), "utf8"));
    const app = config.services.fastploy;
    assert.equal(app.environment.FP_CLOUDFLARE_DNS_API_TOKEN_FILE, "/run/secrets/cloudflare-dns-token");
    assert.deepEqual(app.secrets, [
        {
            source: "cloudflare-dns-token",
            target: "/run/secrets/cloudflare-dns-token",
            uid: "1001",
            gid: "1001",
            mode: 0o400,
        },
    ]);
    assert.deepEqual(config.secrets["cloudflare-dns-token"], { environment: "FP_DOCKER_CLOUDFLARE_DNS_API_TOKEN" });
});

test("Docker takes the Cloudflare DNS token from the host file named in the environment", () => {
    const readFile = (file) => {
        assert.equal(file, `${projectRoot}/.dev/secrets/cloudflare-dns-token`);
        return "token\n";
    };
    const environment = { FP_CLOUDFLARE_DNS_API_TOKEN_FILE: ".dev/secrets/cloudflare-dns-token" };
    assert.equal(dockerCloudflareDnsToken(environment, { readFile }), "token\n");
    assert.throws(() => dockerCloudflareDnsToken({}), /FP_CLOUDFLARE_DNS_API_TOKEN_FILE/);
    const missing = () => {
        throw new Error("private path detail");
    };
    assert.throws(
        () => dockerCloudflareDnsToken(environment, { readFile: missing }),
        /^Error: The Cloudflare DNS API token could not be read\. Check FP_CLOUDFLARE_DNS_API_TOKEN_FILE\.$/,
    );
});

test("Docker database URL uses the Compose network and escapes credentials", () => {
    const url = new URL(
        dockerDatabaseUrl({
            POSTGRES_USER: "user@name",
            POSTGRES_PASSWORD: "p@ss:/?#$word",
            POSTGRES_DB: "app/db",
            DATABASE_URL: "postgresql://host-only@localhost:55432/old",
        }),
    );
    assert.equal(url.hostname, "postgres");
    assert.equal(url.port, "5432");
    assert.equal(decodeURIComponent(url.username), "user@name");
    assert.equal(decodeURIComponent(url.password), "p@ss:/?#$word");
    assert.equal(decodeURIComponent(url.pathname), "/app/db");
    assert.equal(url.searchParams.get("schema"), "public");
});

test("Docker app takes configuration from the injected environment instead of env files", async () => {
    const config = parseYaml(await readFile(new URL("../compose.yml", import.meta.url), "utf8"));
    const app = config.services.fastploy;
    assert.equal(app.env_file, undefined);
    assert.equal(app.environment.FP_PLATFORM_DOMAIN, null);
    assert.equal(app.environment.FP_SMTP_URL, null);
});

test("Zeeli Vault values override the committed development constants", async () => {
    const print = "process.stdout.write(JSON.stringify([process.env.PUBLIC_URL, process.env.POSTGRES_DB]))";
    const env = { PATH: process.env.PATH, PUBLIC_URL: "https://vault.example" };
    // dev:watch passes the file to Node; dev-stack and Prisma load it in-process.
    const flag = await run(process.execPath, ["--env-file=.env.development", "-e", print], { capture: true, env });
    const loaded = await run(process.execPath, ["-e", `process.loadEnvFile(".env.development"); ${print}`], {
        capture: true,
        env,
    });
    for (const { stdout } of [flag, loaded]) {
        assert.deepEqual(JSON.parse(stdout), ["https://vault.example", "fastploy"]);
    }
});

test("port cleanup leaves Docker Desktop and other repositories alone", () => {
    assert.equal(isFastployListener({ command: "/usr/local/bin/node", cwd: projectRoot }), true);
    assert.equal(isFastployListener({ command: ".fastploy/agent/bin/fastploy-agent-gateway", cwd: projectRoot }), true);
    assert.equal(isFastployListener({ command: "com.docker.backend", cwd: projectRoot }), false);
    assert.equal(isFastployListener({ command: "/usr/local/bin/node", cwd: "/some/other/repo" }), false);
    assert.equal(isFastployListener({ command: "postgres", cwd: projectRoot }), false);
});

test("internal Agent gateway port follows its configured URL", () => {
    assert.equal(internalGatewayPort({ FP_AGENT_GATEWAY_INTERNAL_URL: "http://127.0.0.1:4901" }), "4901");
    assert.equal(internalGatewayPort({}), "3901");
});

test("intentional local and external shutdowns are clean exits", () => {
    assert.equal(
        isExpectedServerExit({ code: 129, externalStopRequested: true, shutdownRequested: false, signal: null }),
        true,
    );
    assert.equal(
        isExpectedServerExit({ code: 129, externalStopRequested: false, shutdownRequested: true, signal: null }),
        true,
    );
    assert.equal(
        isExpectedServerExit({ code: 1, externalStopRequested: false, shutdownRequested: false, signal: null }),
        false,
    );
});

test("command runner pipes input, captures output and reports failures", async () => {
    const echo = "process.stdin.pipe(process.stdout); process.stderr.write('warn')";
    const piped = await run(process.execPath, ["-e", echo], { capture: true, input: "hello" });
    assert.equal(piped.code, 0);
    assert.equal(piped.stdout, "hello");
    assert.equal(piped.stderr, "warn");

    const exit = ["-e", "process.stdout.write('out'); process.exit(3)"];
    const allowed = await run(process.execPath, exit, { allowFailure: true, capture: true });
    assert.equal(allowed.code, 3);
    assert.equal(allowed.stdout, "out");
    await assert.rejects(run(process.execPath, exit, { capture: true }), /failed with exit code 3$/);

    const inherited = await run(process.execPath, ["-e", "process.exit(Number(process.env.EXIT_CODE))"], {
        allowFailure: true,
        env: { EXIT_CODE: "0" },
    });
    assert.deepEqual([inherited.code, inherited.stdout], [0, ""]);
});

test("lsof working directory comes from the name field", () => {
    assert.equal(lsofWorkingDirectory("p123\nfcwd\nn/Users/dev/fastploy\n"), "/Users/dev/fastploy");
    assert.equal(lsofWorkingDirectory("p123\r\nn/tmp\r\n"), "/tmp");
    assert.equal(lsofWorkingDirectory(""), undefined);
});

test("process termination tolerates exited processes and stops running ones", async () => {
    await terminateProcess(2 ** 22 + 1, 2 ** 22 + 1);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
    await terminateProcess(child.pid, child.pid);
    assert.equal(await exited, "SIGTERM");
});

const validEnvironment = {
    POSTGRES_DB: "fastploy",
    POSTGRES_USER: "fastploy",
    POSTGRES_PASSWORD: "database-secret",
    POSTGRES_PORT: "55432",
    DATABASE_URL: "postgresql://fastploy@127.0.0.1:55432/fastploy",
    BETTER_AUTH_SECRET: "auth-secret",
    FP_ENCRYPTION_KEY: "encryption-secret",
    FP_AGENT_GATEWAY_KEY: "gateway-secret",
    FP_AGENT_GATEWAY_BINARY: ".fastploy/agent/bin/fastploy-agent-gateway",
    PUBLIC_URL: "https://dev.fastploy.com",
    CLOUDFLARE_TUNNEL_TOKEN: "tunnel-secret",
    FP_SEED_DEVELOPMENT_ACCOUNT: "true",
    FP_DEV_ACCOUNT_EMAIL: "dev@fastploy.com",
    FP_DEV_ACCOUNT_PASSWORD: "twelve-chars",
    FP_PLATFORM_BOOTSTRAP_TOKEN: "x".repeat(32),
};

test("development environment rejects missing, placeholder and weak seeded credentials", () => {
    assert.doesNotThrow(() => validateDevelopmentEnvironment(validEnvironment));
    assert.throws(() => validateDevelopmentEnvironment({ ...validEnvironment, PUBLIC_URL: "" }), /PUBLIC_URL/);
    assert.throws(
        () =>
            validateDevelopmentEnvironment({
                ...validEnvironment,
                FP_ENCRYPTION_KEY: "replace-with-a-key",
                CLOUDFLARE_TUNNEL_TOKEN: "add_the_token",
            }),
        /^Error: Replace placeholder values in Zeeli Vault: FP_ENCRYPTION_KEY, CLOUDFLARE_TUNNEL_TOKEN$/,
    );
    assert.throws(
        () => validateDevelopmentEnvironment({ ...validEnvironment, FP_DEV_ACCOUNT_PASSWORD: "short" }),
        /at least 12 characters/,
    );
    assert.throws(
        () => validateDevelopmentEnvironment({ ...validEnvironment, FP_PLATFORM_BOOTSTRAP_TOKEN: "short" }),
        /at least 32 characters/,
    );
    assert.doesNotThrow(() =>
        validateDevelopmentEnvironment({
            ...validEnvironment,
            FP_SEED_DEVELOPMENT_ACCOUNT: "false",
            FP_DEV_ACCOUNT_PASSWORD: "",
        }),
    );
});

test("dev:local generates its secrets once into a file only this user can read", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "fp-local-secrets-"));
    const file = path.join(directory, ".dev", "local.env");
    try {
        assert.deepEqual(ensureLocalSecrets(file), generatedSecrets);
        assert.equal(statSync(file).mode & 0o777, 0o600);
        const first = parseEnv(readFileSync(file, "utf8"));
        for (const name of generatedSecrets) assert.match(first[name], /^[A-Za-z0-9_-]{43}$/);
        assert.equal(new Set(Object.values(first)).size, generatedSecrets.length);

        // A later run keeps every value, so the local database stays readable and the account keeps its password.
        assert.deepEqual(ensureLocalSecrets(file), []);
        assert.deepEqual(parseEnv(readFileSync(file, "utf8")), first);

        writeFileSync(file, `BETTER_AUTH_SECRET=${first.BETTER_AUTH_SECRET}\n`, { mode: 0o600 });
        assert.deepEqual(
            ensureLocalSecrets(file),
            generatedSecrets.filter((name) => name !== "BETTER_AUTH_SECRET"),
        );
        assert.equal(parseEnv(readFileSync(file, "utf8")).BETTER_AUTH_SECRET, first.BETTER_AUTH_SECRET);
    } finally {
        rmSync(directory, { force: true, recursive: true });
    }
});

test("dev:local serves on loopback without the Agent gateway unless the developer says otherwise", () => {
    assert.deepEqual(localDefaults({}), { PUBLIC_URL: "http://localhost:3851", FP_START_AGENT_GATEWAY: "false" });
    assert.deepEqual(localDefaults({ PORT: "4000" }).PUBLIC_URL, "http://localhost:4000");
    assert.deepEqual(localDefaults({ PUBLIC_URL: "https://ana.dev.example.com", FP_START_AGENT_GATEWAY: "true" }), {});
});

test("PostgreSQL alone starts without the tunnel token, which only the full stack requires", async () => {
    const config = parseYaml(await readFile(new URL("../compose.yml", import.meta.url), "utf8"));
    assert.match(config.services.cloudflared.environment.TUNNEL_TOKEN, /^\$\{CLOUDFLARE_TUNNEL_TOKEN:-\}$/);
    assert.throws(
        () => validateDevelopmentEnvironment({ ...validEnvironment, CLOUDFLARE_TUNNEL_TOKEN: "" }),
        /CLOUDFLARE_TUNNEL_TOKEN/,
    );
});

test("a Docker build pings no dead-man check unless the developer sets one", async () => {
    const config = parseYaml(await readFile(new URL("../compose.yml", import.meta.url), "utf8"));
    assert.match(config.services.fastploy.environment.FP_DEAD_MAN_URL, /^\$\{FP_DEAD_MAN_URL:-data:,\}$/);
});

test("a developer's own settings override Zeeli Vault and the committed constants", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "fp-developer-env-"));
    const file = path.join(directory, ".env.development.local");
    try {
        assert.deepEqual(developerOverrides(file), {});
        writeFileSync(file, "PUBLIC_URL=https://ana.dev.example.com\nCLOUDFLARE_TUNNEL_TOKEN=ana-tunnel\n");
        assert.deepEqual(developerOverrides(file), {
            PUBLIC_URL: "https://ana.dev.example.com",
            CLOUDFLARE_TUNNEL_TOKEN: "ana-tunnel",
        });
    } finally {
        rmSync(directory, { force: true, recursive: true });
    }
});

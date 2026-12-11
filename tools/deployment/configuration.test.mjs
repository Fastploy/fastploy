import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { test, vi } from "vitest";
import { productionConfiguration } from "../fixtures/production-configuration.mjs";
import { configurationFiles, configurationFromEnvironment, exportConfiguration } from "./configuration.mjs";

async function temporaryDirectory(context) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "fp-config-"));
    context.onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

test("writes private files for the host, with only application values in runtime.env", async (context) => {
    const source = {
        ...productionConfiguration(),
        RELEASE_APP_PRIVATE_KEY: "must-not-export",
        FP_PLATFORM_BOOTSTRAP_TOKEN: "bootstrap-value",
        FP_CLOUDFLARE_OAUTH_CLIENT_ID: "cloudflare-client",
        FP_CLOUDFLARE_OAUTH_CLIENT_SECRET: "line1\nline2",
    };
    const directory = path.join(await temporaryDirectory(context), "configuration");
    await exportConfiguration([directory], source);
    const read = (name) => fs.readFile(path.join(directory, name), "utf8");
    const runtime = parseEnv(await read("runtime.env"));
    assert.equal(runtime.PUBLIC_URL, "https://platform.test");
    assert.equal(runtime.FP_SECRETS_DIR, "/opt/fastploy/secrets");
    assert.equal(runtime.FP_WAL_DIR, "/opt/fastploy/wal");
    assert.equal(runtime.FP_PLATFORM_BOOTSTRAP_TOKEN_FILE, "/run/secrets/bootstrap-token");
    assert.equal(runtime.GITHUB_APP_PRIVATE_KEY_FILE, "");
    assert.equal(runtime.POSTGRES_PASSWORD, undefined);
    assert.equal(runtime.FP_CHECKPOINT_KEY, undefined);
    assert.equal(await read("secrets/cloudflare-oauth-client-secret"), "line1\nline2");
    assert.equal(await read("recovery/key"), "a".repeat(64));
    assert.equal(await read("host/tunnel-token"), "test-tunnel-token");
    const everything = await fs.readdir(directory, { recursive: true });
    for (const name of everything) {
        const mode = (await fs.stat(path.join(directory, name))).mode & 0o777;
        assert.equal(mode & 0o077, 0, `${name} is private`);
        if (!name.endsWith(".env") && (await fs.stat(path.join(directory, name))).isFile())
            assert.notEqual(await read(name), "must-not-export");
    }
    assert.equal(everything.includes("secrets/github-app-private-key"), false);
    // An existing directory is never reused.
    await assert.rejects(exportConfiguration([directory], source), /EEXIST/);
});

test("the previous encryption key reaches the application only while a rotation sets it", () => {
    const files = (patch) =>
        configurationFiles(configurationFromEnvironment({ ...productionConfiguration(), ...patch }));
    assert.equal(parseEnv(files({})["runtime.env"]).FP_ENCRYPTION_KEY_PREVIOUS_FILE, "");
    assert.equal(files({})["secrets/encryption-key-previous"], undefined);
    const rotating = files({ FP_ENCRYPTION_KEY: "new-key", FP_ENCRYPTION_KEY_PREVIOUS: "test-encryption-key" });
    assert.equal(
        parseEnv(rotating["runtime.env"]).FP_ENCRYPTION_KEY_PREVIOUS_FILE,
        "/run/secrets/encryption-key-previous",
    );
    assert.equal(rotating["secrets/encryption-key-previous"], "test-encryption-key");
    assert.equal(rotating["secrets/encryption-key"], "new-key");
});

test("the configuration revision changes with any value, secrets included", () => {
    const revision = (patch) =>
        parseEnv(
            configurationFiles(configurationFromEnvironment({ ...productionConfiguration(), ...patch }))["runtime.env"],
        ).FP_CONFIG_REVISION;
    assert.match(revision({}), /^[a-f0-9]{64}$/);
    assert.equal(revision({}), revision({}));
    assert.notEqual(revision({}), revision({ FP_SMTP_URL: "smtp://changed.test:587" }));
    assert.notEqual(revision({}), revision({ FP_EMAIL_FROM: "Other <other@platform.test>" }));
});

test("configuration rejects missing, malformed, injectable and incomplete values without printing secrets", async () => {
    const source = productionConfiguration();
    for (const patch of [
        { POSTGRES_PASSWORD: "" },
        { CLOUDFLARE_TUNNEL_TOKEN: "" },
        // A dead control plane or a failed backup pages only through the dead-man check.
        { FP_DEAD_MAN_URL: "" },
        { FP_DEAD_MAN_URL: "http://hc-ping.test/check" },
        { PUBLIC_URL: "http://local" },
        { FP_EMAIL_FROM: "secret\nINJECT=value" },
        { FP_EMAIL_FROM: "$EXPANSION" },
        { FP_EMAIL_FROM: "`expansion`" },
        { FP_CHECKPOINT_KEY: "bad-key" },
        { GITHUB_APP_ID: "123" },
        { FP_SMTP_URL: 123 },
        { FP_SMTP_URL: "smtp://nul\0secret@mail.test" },
        { FP_SMTP_URL: "https://mail.test" },
        { FP_CLOUDFLARE_OAUTH_CLIENT_ID: "client" },
        // Fastploy Backups needs its whole key, or none of it.
        { FP_BACKUPS_R2_BUCKET: "fastploy-backups" },
        { FP_BACKUPS_R2_SECRET_ACCESS_KEY: "secret" },
    ])
        assert.throws(() => configurationFromEnvironment({ ...source, ...patch }));
    assert.throws(
        () => configurationFromEnvironment({ ...source, FP_DEAD_MAN_URL: "" }),
        (error) => error.message === "Missing production configuration: FP_DEAD_MAN_URL",
    );
    assert.throws(
        () => configurationFromEnvironment({ ...source, FP_SMTP_URL: "mailer:hidden-password@mail.test" }),
        (error) => error.message === "FP_SMTP_URL must be an smtp:// or smtps:// URL.",
    );
    const backups = configurationFromEnvironment({
        ...source,
        FP_BACKUPS_R2_ACCOUNT_ID: "account",
        FP_BACKUPS_R2_BUCKET: "fastploy-backups",
        FP_BACKUPS_R2_ACCESS_KEY_ID: "key",
        FP_BACKUPS_R2_SECRET_ACCESS_KEY: "secret",
    });
    assert.equal(backups.secrets.FP_BACKUPS_R2_SECRET_ACCESS_KEY, "secret");
    const configured = configurationFromEnvironment({
        ...source,
        GITHUB_APP_ID: "123",
        GITHUB_APP_SLUG: "app",
        GITHUB_APP_CLIENT_ID: "id",
        GITHUB_APP_CLIENT_SECRET: "client",
        GITHUB_APP_PRIVATE_KEY: "private\nkey",
        GITHUB_APP_WEBHOOK_SECRET: "webhook",
    });
    assert.equal(configured.secrets.GITHUB_APP_PRIVATE_KEY, "private\nkey");
    await assert.rejects(exportConfiguration([], source), /Usage/);
});

test("--check validates the vault's values without writing a file", async (context) => {
    const log = vi.spyOn(console, "log").mockReturnValue(undefined);
    const mkdir = vi.spyOn(fs, "mkdir");
    context.onTestFinished(() => {
        log.mockRestore();
        mkdir.mockRestore();
    });
    await exportConfiguration(["--check"], productionConfiguration());
    assert.equal(mkdir.mock.calls.length, 0);
    assert.deepEqual(log.mock.calls, [["The production configuration is complete."]]);
    await assert.rejects(
        exportConfiguration(["--check"], { ...productionConfiguration(), FP_DEAD_MAN_URL: "" }),
        (error) => error.message === "Missing production configuration: FP_DEAD_MAN_URL",
    );
});

test("the vault key list names exactly the values the configuration reads", async (context) => {
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    context.onTestFinished(() => write.mockRestore());
    await exportConfiguration(["--keys"]);
    const printed = write.mock.calls[0][0];
    assert.match(printed, /^[A-Z0-9_,]+\n$/);
    const keys = printed.trim().split(",");
    const { variables, secrets } = configurationFromEnvironment(productionConfiguration());
    assert.deepEqual([...keys].sort(), [...Object.keys(variables), ...Object.keys(secrets)].sort());
});

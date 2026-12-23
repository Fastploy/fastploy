// Turns the production configuration the release job reads from Zeeli Vault into the files deploy/deploy.sh
// installs under /opt/fastploy on the host.
//   node tools/deployment/configuration.mjs --keys      the vault keys to read, comma-separated
//   node tools/deployment/configuration.mjs --check     validates them and writes nothing, so a release fails early
//   node tools/deployment/configuration.mjs DIRECTORY   validates them and writes runtime.env, secrets/, recovery/ and host/
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Where deploy.sh installs the secret files on the host. Compose mounts them from here. */
const HOST_SECRETS_DIR = "/opt/fastploy/secrets";
/** The WAL archive's rclone configuration, which deploy/backup.sh writes for PostgreSQL. */
const HOST_WAL_DIR = "/opt/fastploy/wal";

const requiredVariables = [
    "PUBLIC_URL",
    "FP_PLATFORM_DOMAIN",
    "FP_CLOUDFLARE_ZONE_ID",
    "FP_EMAIL_FROM",
    "FP_ACME_EMAIL",
    "FP_CHECKPOINT_REMOTE",
    "FP_DEAD_MAN_URL",
];
const optionalVariables = [
    "FP_CANARY_COMPUTE_ID",
    "FP_ENABLE_PRIVILEGED_APPS",
    "GITHUB_APP_ID",
    "GITHUB_APP_SLUG",
    "GITHUB_APP_CLIENT_ID",
    "FP_CLOUDFLARE_OAUTH_CLIENT_ID",
    "FP_BACKUPS_R2_ACCOUNT_ID",
    "FP_BACKUPS_R2_BUCKET",
    "FP_BACKUPS_R2_ACCESS_KEY_ID",
];
const secretFiles = {
    POSTGRES_PASSWORD: "postgres-password",
    BETTER_AUTH_SECRET: "auth-secret",
    FP_ENCRYPTION_KEY: "encryption-key",
    // Set only while a rotation re-encrypts stored values.
    FP_ENCRYPTION_KEY_PREVIOUS: "encryption-key-previous",
    FP_AGENT_GATEWAY_KEY: "agent-gateway-key",
    FP_CLOUDFLARE_DNS_API_TOKEN: "cloudflare-dns-token",
    FP_SMTP_URL: "smtp-url",
    FP_PLATFORM_BOOTSTRAP_TOKEN: "bootstrap-token",
    GITHUB_APP_CLIENT_SECRET: "github-app-client-secret",
    GITHUB_APP_PRIVATE_KEY: "github-app-private-key",
    GITHUB_APP_WEBHOOK_SECRET: "github-app-webhook-secret",
    FP_CLOUDFLARE_OAUTH_CLIENT_SECRET: "cloudflare-oauth-client-secret",
    FP_BACKUPS_R2_SECRET_ACCESS_KEY: "backups-r2-secret-access-key",
};
// The secrets deploy.sh refuses to change, because stored data, enrolled Servers and backups depend on them.
// FP_ENCRYPTION_KEY changes only through a rotation, with the running key as FP_ENCRYPTION_KEY_PREVIOUS, and
// BETTER_AUTH_SECRET only with the marker its runbook makes on the host (docs/security-incident-response.md).
const stableSecrets = ["POSTGRES_PASSWORD", "BETTER_AUTH_SECRET", "FP_ENCRYPTION_KEY", "FP_AGENT_GATEWAY_KEY"];
// Host secrets: backups and the tunnel use them, no container does.
const hostFiles = {
    FP_CHECKPOINT_KEY: "recovery/key",
    FP_CHECKPOINT_RCLONE_CONFIG: "recovery/rclone.conf",
    CLOUDFLARE_TUNNEL_TOKEN: "host/tunnel-token",
};
const requiredSecrets = [...stableSecrets, "FP_CLOUDFLARE_DNS_API_TOKEN", "FP_SMTP_URL", ...Object.keys(hostFiles)];
const allSecrets = [...Object.keys(secretFiles), ...Object.keys(hostFiles)];
// Every name the release job reads from the vault. Optional names must still exist there, empty when unused.
const configurationKeys = [...requiredVariables, ...optionalVariables, ...allSecrets];

function values(source, keys) {
    return Object.fromEntries(
        keys.map((key) => {
            const value = source[key] ?? "";
            if (typeof value !== "string" || value.includes("\0")) throw Error(`Invalid configuration field: ${key}`);
            return [key, value.trim()];
        }),
    );
}

export function configurationFromEnvironment(source) {
    const variables = values(source, [...requiredVariables, ...optionalVariables]);
    const secrets = values(source, allSecrets);
    for (const key of [...requiredVariables, ...requiredSecrets])
        if (!(variables[key] || secrets[key])) throw Error(`Missing production configuration: ${key}`);
    for (const [key, value] of Object.entries(variables))
        if (/["`\\$\r\n]/.test(value)) throw Error(`Configuration variable must be a plain single-line value: ${key}`);
    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i.test(variables.PUBLIC_URL))
        throw Error("PUBLIC_URL must be an HTTPS origin.");
    if (URL.parse(variables.FP_DEAD_MAN_URL)?.protocol !== "https:")
        throw Error("FP_DEAD_MAN_URL must be an https:// URL.");
    if (!/^[a-f0-9]{64}$/i.test(secrets.FP_CHECKPOINT_KEY))
        throw Error("FP_CHECKPOINT_KEY must contain 64 hexadecimal characters.");
    if (!["smtp:", "smtps:"].includes(URL.parse(secrets.FP_SMTP_URL)?.protocol))
        throw Error("FP_SMTP_URL must be an smtp:// or smtps:// URL.");
    validateGitHubApplication(variables, secrets);
    if (Boolean(variables.FP_CLOUDFLARE_OAUTH_CLIENT_ID) !== Boolean(secrets.FP_CLOUDFLARE_OAUTH_CLIENT_SECRET))
        throw Error("Set both FP_CLOUDFLARE_OAUTH_CLIENT_ID and FP_CLOUDFLARE_OAUTH_CLIENT_SECRET, or neither.");
    const backups = ["FP_BACKUPS_R2_ACCOUNT_ID", "FP_BACKUPS_R2_BUCKET", "FP_BACKUPS_R2_ACCESS_KEY_ID"];
    if (
        new Set([...backups.map((key) => Boolean(variables[key])), Boolean(secrets.FP_BACKUPS_R2_SECRET_ACCESS_KEY)])
            .size > 1
    )
        throw Error("Set all of FP_BACKUPS_R2_ACCOUNT_ID, _BUCKET, _ACCESS_KEY_ID and _SECRET_ACCESS_KEY, or none.");
    return { variables, secrets };
}

function validateGitHubApplication(variables, secrets) {
    const github = [
        "GITHUB_APP_ID",
        "GITHUB_APP_SLUG",
        "GITHUB_APP_CLIENT_ID",
        "GITHUB_APP_CLIENT_SECRET",
        "GITHUB_APP_PRIVATE_KEY",
        "GITHUB_APP_WEBHOOK_SECRET",
    ];
    if (github.some((key) => variables[key] || secrets[key]))
        for (const key of github)
            if (!(variables[key] || secrets[key])) throw Error(`Incomplete platform GitHub App configuration: ${key}`);
}

/** The files deploy.sh installs, by path relative to /opt/fastploy. */
export function configurationFiles(configuration) {
    const { variables, secrets } = configuration;
    const runtime = {
        ...variables,
        FP_SECRETS_DIR: HOST_SECRETS_DIR,
        FP_WAL_DIR: HOST_WAL_DIR,
        // Changes with any value, secrets included, so Compose recreates the containers that read them.
        FP_CONFIG_REVISION: createHash("sha256").update(JSON.stringify(configuration)).digest("hex"),
    };
    const files = {};
    for (const [key, name] of Object.entries(hostFiles)) files[name] = secrets[key];
    for (const [key, name] of Object.entries(secretFiles)) {
        if (secrets[key]) files[`secrets/${name}`] = secrets[key];
        if (!requiredSecrets.includes(key)) runtime[`${key}_FILE`] = secrets[key] ? `/run/secrets/${name}` : "";
    }
    files["runtime.env"] = `${Object.entries(runtime)
        .map(([key, value]) => `${key}="${value}"`)
        .join("\n")}\n`;
    return files;
}

async function writeConfiguration(directory, configuration) {
    await fs.mkdir(directory, { mode: 0o700 });
    for (const [name, contents] of Object.entries(configurationFiles(configuration))) {
        const file = path.join(directory, name);
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await fs.writeFile(file, contents, { mode: 0o600, flag: "wx" });
    }
}

export async function exportConfiguration(argv, source = process.env) {
    if (argv.length === 1 && argv[0] === "--keys") {
        process.stdout.write(`${configurationKeys.join(",")}\n`);
        return;
    }
    if (argv.length === 1 && argv[0] === "--check") {
        configurationFromEnvironment(source);
        console.log("The production configuration is complete.");
        return;
    }
    if (argv.length !== 1) throw Error("Usage: configuration.mjs --keys | --check | DIRECTORY");
    await writeConfiguration(path.resolve(argv[0]), configurationFromEnvironment(source));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    // Messages name keys, never values.
    await exportConfiguration(process.argv.slice(2)).catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

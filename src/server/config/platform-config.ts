import fs from "node:fs";
import * as z from "zod";
import { parsePostgresImages } from "../apps/postgres-images";

/** Values Compose and shells write for an unset variable; treated as absent. */
const isBlank = (value: string | undefined) => value === undefined || value.trim() === "";

export function readSecret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const file = env[`${name}_FILE`]?.trim();
    if (file) {
        try {
            const contents = fs.readFileSync(file, "utf8").trim();
            if (contents) return contents;
            throw new Error("the file is empty");
        } catch (error) {
            throw new PlatformConfigError(
                `${name}_FILE could not be read: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    const value = env[name]?.trim();
    return isBlank(value) ? undefined : value;
}

export function requireSecret(name: string, env: NodeJS.ProcessEnv = process.env): string {
    const value = readSecret(name, env);
    if (!value) throw new PlatformConfigError(`${name} is not configured. Set ${name} or ${name}_FILE.`);
    return value;
}

class PlatformConfigError extends Error {
    override name = "PlatformConfigError";
}

const url = z.string().trim().url();
const nonEmpty = z.string().trim().min(1);

const platformSchema = z.object({
    /** Setup commands and authentication embed it. */
    PUBLIC_URL: url,
    /** Carries generated domains and the `acme.` challenge records customers delegate to. */
    FP_PLATFORM_DOMAIN: nonEmpty,
    FP_CLOUDFLARE_ZONE_ID: nonEmpty,
    /** Pulled by customer Compute without credentials. */
    FP_BACKUP_RUNNER_IMAGE: nonEmpty,
    /** Checked when set. */
    FP_POSTGRES_IMAGES: z
        .string()
        .trim()
        .optional()
        .superRefine((value, context) => {
            if (!value) return;
            try {
                parsePostgresImages(value);
            } catch (error) {
                context.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
            }
        }),
    FP_PLATFORM_DNS_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    FP_ACME_EMAIL: z.string().trim().email().optional(),
    /** Let's Encrypt's production directory when unset. */
    FP_ACME_DIRECTORY_URL: z.union([z.literal(""), url]).optional(),
    FP_EMAIL_FROM: nonEmpty,
    /** Where Volumes, Backups and build workspaces live on disk. */
    FP_STORAGE_ROOT: z.string().trim().optional(),
    FP_GIT_SSH_KNOWN_HOSTS_FILE: z.string().trim().optional(),
    /** Off unless the operator turns it on deliberately. */
    FP_ENABLE_PRIVILEGED_APPS: z.enum(["true", "false"]).default("false"),
    /** Internal Compute that receives every new Fastploy OS and Agent target first. Empty turns it off. */
    FP_CANARY_COMPUTE_ID: z.union([z.literal(""), z.uuid()]).optional(),
    /** Fastploy Backups: the R2 bucket of Fastploy's own account and its parent key's ID. Empty turns it off. */
    FP_BACKUPS_R2_ACCOUNT_ID: z.string().trim().optional(),
    FP_BACKUPS_R2_BUCKET: z.string().trim().optional(),
    FP_BACKUPS_R2_ACCESS_KEY_ID: z.string().trim().optional(),
    /**
     * Dead-man check (healthchecks.io style) the control plane pings every healthy minute and a failed backup posts
     * to. Required, so a hung control plane or a stale backup pages someone instead of going unnoticed.
     */
    FP_DEAD_MAN_URL: z
        .string({ error: "set the ping URL of the dead-man check" })
        .trim()
        .min(1, "set the ping URL of the dead-man check")
        .pipe(url),
});

/** Secrets, listed separately because each also accepts a `_FILE` variant. */
const REQUIRED_SECRETS = ["BETTER_AUTH_SECRET", "FP_ENCRYPTION_KEY", "FP_AGENT_GATEWAY_KEY", "FP_SMTP_URL"] as const;

// Each is reported by the feature that needs it; FP_ENCRYPTION_KEY_PREVIOUS is set only while a key rotation runs.

const OPTIONAL_SECRETS = [
    "POSTGRES_PASSWORD",
    "FP_ENCRYPTION_KEY_PREVIOUS",
    "FP_PLATFORM_BOOTSTRAP_TOKEN",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_APP_WEBHOOK_SECRET",
    "FP_CLOUDFLARE_OAUTH_CLIENT_SECRET",
    "FP_BACKUPS_R2_SECRET_ACCESS_KEY",
] as const;

/** Resolve file-backed values before framework imports and child processes read environment variables. */
export function loadRuntimeEnvironment(env: NodeJS.ProcessEnv = process.env) {
    for (const name of [...REQUIRED_SECRETS, ...OPTIONAL_SECRETS]) {
        const value = readSecret(name, env);
        if (value !== undefined) env[name] = value;
    }
    env.DATABASE_URL = resolveDatabaseUrl(env);
    if (env.PUBLIC_URL) env.BETTER_AUTH_URL = env.PUBLIC_URL;
}

/** Fails with one readable list instead of one variable at a time. */
export function validatePlatformConfig(env: NodeJS.ProcessEnv = process.env) {
    const parsed = platformSchema.safeParse(env);
    const problems = parsed.success
        ? []
        : parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`);
    const checks = [
        ...REQUIRED_SECRETS.map((name) => () => requireSecret(name, env)),
        () => readSmtpUrl(env),
        () => zeeliVaultOrigin(env),
    ];
    for (const check of checks) {
        try {
            check();
        } catch (error) {
            problems.push(error instanceof Error ? error.message : String(error));
        }
    }
    if (problems.length > 0) {
        throw new PlatformConfigError(`Fastploy cannot start. Fix these settings:\n  - ${problems.join("\n  - ")}`);
    }
    if (!parsed.success) throw new PlatformConfigError("Invalid platform configuration.");
    return parsed.data;
}

const PROCESS_ROLES = ["all", "api", "worker", "migrate"] as const;
export type ProcessRole = (typeof PROCESS_ROLES)[number];

/**
 * `api` serves the dashboard, the API and the Agent gateway; `worker` runs the reconcilers, watches and schedules;
 * `migrate` updates the database and exits; `all`, the default, does all three.
 */
export function processRole(env: Record<string, string | undefined> = process.env): ProcessRole {
    const role = env.FP_ROLE?.trim() || "all";
    const known = PROCESS_ROLES.find((candidate) => candidate === role);
    if (!known) throw new PlatformConfigError(`FP_ROLE must be one of ${PROCESS_ROLES.join(", ")}, not ${role}.`);
    return known;
}

/**
 * Building it here lets a password contain any character. `DATABASE_CONNECTION_LIMIT` becomes the URL's
 * `connection_limit`: the most connections each Prisma pool of the process holds.
 */
export function resolveDatabaseUrl(env: NodeJS.ProcessEnv = process.env) {
    const explicitUrl = env.DATABASE_URL?.trim();
    if (explicitUrl) return explicitUrl;
    const limit = env.DATABASE_CONNECTION_LIMIT?.trim();
    if (limit && !/^[1-9]\d{0,2}$/.test(limit))
        throw new PlatformConfigError("DATABASE_CONNECTION_LIMIT must be a whole number from 1 to 999.");
    const password = readSecret("POSTGRES_PASSWORD", env);
    if (!password) {
        throw new PlatformConfigError("Set DATABASE_URL, or POSTGRES_PASSWORD for the bundled PostgreSQL.");
    }
    const user = env.POSTGRES_USER?.trim() || "fastploy";
    const host = env.POSTGRES_HOST?.trim() || "postgres";
    const port = env.POSTGRES_PORT?.trim() || "5432";
    const database = env.POSTGRES_DB?.trim() || "fastploy";
    const credentials = `${encodeURIComponent(user)}:${encodeURIComponent(password)}`;
    return `postgresql://${credentials}@${host}:${port}/${database}?schema=public${limit ? `&connection_limit=${limit}` : ""}`;
}

/** A Nodemailer connection URL; never echoed, because it carries credentials. */
export function readSmtpUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const value = readSecret("FP_SMTP_URL", env);
    if (value && !["smtp:", "smtps:"].includes(URL.parse(value)?.protocol ?? "")) {
        throw new PlatformConfigError("FP_SMTP_URL must be an smtp:// or smtps:// URL.");
    }
    return value;
}

export function isEmailDeliveryEnabled() {
    return readSmtpUrl() !== undefined;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/**
 * Also the audience of every token Fastploy signs for it. HTTPS only, except a Vault on this machine during
 * development.
 */
export function zeeliVaultOrigin(env: NodeJS.ProcessEnv = process.env): string {
    const url = URL.parse(env.FP_ZEELI_VAULT_URL?.trim() || "https://vault.zeeli.dev");
    const local = url?.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
    if (!url || !(url.protocol === "https:" || local)) {
        throw new PlatformConfigError(
            "FP_ZEELI_VAULT_URL must be an https:// URL, or http://localhost in development.",
        );
    }
    return url.origin;
}

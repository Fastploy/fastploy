import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    isEmailDeliveryEnabled,
    loadRuntimeEnvironment,
    processRole,
    readSecret,
    readSmtpUrl,
    requireSecret,
    resolveDatabaseUrl,
    validatePlatformConfig,
    zeeliVaultOrigin,
} from "./platform-config";

const complete: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    PUBLIC_URL: "https://app.example.com",
    FP_PLATFORM_DOMAIN: "fastploy.app",
    FP_CLOUDFLARE_ZONE_ID: "zone-1",
    FP_BACKUP_RUNNER_IMAGE: "ghcr.io/fastploy/backup-runner@sha256:abc",
    FP_EMAIL_FROM: "Fastploy <test@example.com>",
    BETTER_AUTH_SECRET: "set-for-tests",
    FP_ENCRYPTION_KEY: "set-for-tests",
    FP_AGENT_GATEWAY_KEY: "set-for-tests",
    FP_SMTP_URL: "smtp://mailer:secret@smtp.example.com:587",
    FP_DEAD_MAN_URL: "https://hc-ping.com/check-1",
};

const secrets = ["BETTER_AUTH_SECRET", "FP_ENCRYPTION_KEY", "FP_AGENT_GATEWAY_KEY"];

function writeSecretFile(contents: string) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fp-config-")), "secret");
    fs.writeFileSync(file, contents);
    return file;
}

beforeEach(() => {
    for (const name of secrets) vi.stubEnv(name, "set-for-tests");
});
afterEach(() => vi.unstubAllEnvs());

describe("validatePlatformConfig", () => {
    it("accepts a complete configuration", () => {
        expect(validatePlatformConfig(complete).FP_PLATFORM_DNS_TTL_SECONDS).toBe(60);
        expect(validatePlatformConfig(complete).FP_ENABLE_PRIVILEGED_APPS).toBe("false");
    });

    it("reports every missing setting at once instead of one per restart", () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "");

        const failure = (() => {
            try {
                validatePlatformConfig({ ...complete, PUBLIC_URL: "", FP_PLATFORM_DOMAIN: "", FP_ENCRYPTION_KEY: "" });
            } catch (error) {
                return error instanceof Error ? error.message : String(error);
            }
            return undefined;
        })();

        expect(failure).toContain("PUBLIC_URL");
        expect(failure).toContain("FP_PLATFORM_DOMAIN");
        expect(failure).toContain("FP_ENCRYPTION_KEY is not configured");
    });

    it("refuses a public URL that is not a URL", () => {
        expect(() => validatePlatformConfig({ ...complete, PUBLIC_URL: "app.example.com" })).toThrow("PUBLIC_URL");
    });

    it("accepts an empty or UUID canary Compute and refuses anything else", () => {
        const canary = "12345678-1234-4123-8123-123456789abc";
        expect(validatePlatformConfig({ ...complete, FP_CANARY_COMPUTE_ID: "" }).FP_CANARY_COMPUTE_ID).toBe("");
        expect(validatePlatformConfig({ ...complete, FP_CANARY_COMPUTE_ID: canary }).FP_CANARY_COMPUTE_ID).toBe(canary);
        expect(() => validatePlatformConfig({ ...complete, FP_CANARY_COMPUTE_ID: "canary" })).toThrow(
            "FP_CANARY_COMPUTE_ID",
        );
    });

    it("refuses to start without a dead-man check, so a hung control plane or a failed backup pages someone", () => {
        for (const value of [undefined, "", "  "]) {
            expect(() => validatePlatformConfig({ ...complete, FP_DEAD_MAN_URL: value })).toThrow(
                "FP_DEAD_MAN_URL: set the ping URL of the dead-man check",
            );
        }
        expect(() => validatePlatformConfig({ ...complete, FP_DEAD_MAN_URL: "hc-ping.com/check-1" })).toThrow(
            "FP_DEAD_MAN_URL",
        );
    });
});

describe("secrets", () => {
    it("prefers a mounted file, so the value stays out of the environment", () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "from-environment");
        vi.stubEnv("FP_ENCRYPTION_KEY_FILE", writeSecretFile("from-file\n"));

        expect(readSecret("FP_ENCRYPTION_KEY")).toBe("from-file");
    });

    it("says which setting to fix when a secret is missing", () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "");

        expect(() => requireSecret("FP_ENCRYPTION_KEY")).toThrow(
            "FP_ENCRYPTION_KEY is not configured. Set FP_ENCRYPTION_KEY or FP_ENCRYPTION_KEY_FILE.",
        );
    });

    it("fails loudly when the file cannot be read rather than falling back", () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "from-environment");
        vi.stubEnv("FP_ENCRYPTION_KEY_FILE", "/nonexistent/secret");

        expect(() => readSecret("FP_ENCRYPTION_KEY")).toThrow("FP_ENCRYPTION_KEY_FILE could not be read");
    });
});

describe("resolveDatabaseUrl", () => {
    it("uses an explicit connection string", () => {
        expect(
            resolveDatabaseUrl({
                NODE_ENV: "production",
                DATABASE_URL: "postgresql://someone@db:5432/fastploy",
            }),
        ).toBe("postgresql://someone@db:5432/fastploy");
    });

    it("escapes the password so it does not have to be URL-safe", () => {
        vi.stubEnv("POSTGRES_PASSWORD", "p@ss:w/rd?#");

        expect(resolveDatabaseUrl({ NODE_ENV: "production", POSTGRES_PASSWORD: "p@ss:w/rd?#" })).toBe(
            "postgresql://fastploy:p%40ss%3Aw%2Frd%3F%23@postgres:5432/fastploy?schema=public",
        );
    });

    it("limits each Prisma pool of the process as its role's DATABASE_CONNECTION_LIMIT says", () => {
        const env: NodeJS.ProcessEnv = {
            NODE_ENV: "production",
            POSTGRES_PASSWORD: "secret",
            DATABASE_CONNECTION_LIMIT: "12",
        };

        expect(resolveDatabaseUrl(env)).toBe(
            "postgresql://fastploy:secret@postgres:5432/fastploy?schema=public&connection_limit=12",
        );
        expect(() => resolveDatabaseUrl({ ...env, DATABASE_CONNECTION_LIMIT: "0" })).toThrow(
            "DATABASE_CONNECTION_LIMIT must be a whole number from 1 to 999.",
        );
        expect(() => resolveDatabaseUrl({ ...env, DATABASE_CONNECTION_LIMIT: "ten" })).toThrow("whole number");
    });

    it("asks for one of the two ways to reach PostgreSQL", () => {
        expect(() => resolveDatabaseUrl({ NODE_ENV: "production" })).toThrow("Set DATABASE_URL, or POSTGRES_PASSWORD");
    });
});

describe("email delivery", () => {
    it("follows the SMTP URL, because there is no other way to send", () => {
        vi.stubEnv("FP_SMTP_URL", "");
        expect(isEmailDeliveryEnabled()).toBe(false);

        vi.stubEnv("FP_SMTP_URL", "smtps://mailer:secret@smtp.example.com:465");
        expect(isEmailDeliveryEnabled()).toBe(true);
    });

    it("reads the SMTP URL from a mounted file", () => {
        const env: NodeJS.ProcessEnv = {
            NODE_ENV: "production",
            FP_SMTP_URL_FILE: writeSecretFile("SMTP://smtp.example.com:587\n"),
        };
        expect(readSmtpUrl(env)).toBe("SMTP://smtp.example.com:587");
    });

    it("refuses a URL that is not SMTP without echoing its credentials", () => {
        for (const value of [
            "https://mailer:secret@smtp.example.com",
            "smtp.example.com:587",
            "mailer:secret",
            "not a URL",
        ]) {
            vi.stubEnv("FP_SMTP_URL", value);
            expect(() => isEmailDeliveryEnabled()).toThrow(/^FP_SMTP_URL must be an smtp:\/\/ or smtps:\/\/ URL\.$/);
        }
    });
});

describe("runtime secret loading", () => {
    it("resolves mounted secrets before raw environment consumers and builds the database URL", () => {
        const env: NodeJS.ProcessEnv = {
            NODE_ENV: "production",
            PUBLIC_URL: "https://app.example.com",
            POSTGRES_PASSWORD_FILE: writeSecretFile("p@ss:word\n"),
            FP_AGENT_GATEWAY_KEY_FILE: writeSecretFile("gateway-key\n"),
            FP_PLATFORM_BOOTSTRAP_TOKEN_FILE: writeSecretFile("owner-token\n"),
        };
        loadRuntimeEnvironment(env);
        expect(env.FP_AGENT_GATEWAY_KEY).toBe("gateway-key");
        expect(env.FP_PLATFORM_BOOTSTRAP_TOKEN).toBe("owner-token");
        expect(env.BETTER_AUTH_URL).toBe(env.PUBLIC_URL);
        expect(env.DATABASE_URL).toBe("postgresql://fastploy:p%40ss%3Aword@postgres:5432/fastploy?schema=public");
    });

    it("leaves optional unset secrets absent and retains an explicit database connection", () => {
        const env: NodeJS.ProcessEnv = {
            NODE_ENV: "production",
            DATABASE_URL: "postgresql://db/fastploy",
            FP_PLATFORM_BOOTSTRAP_TOKEN_FILE: "",
        };
        loadRuntimeEnvironment(env);
        expect(env.FP_PLATFORM_BOOTSTRAP_TOKEN).toBeUndefined();
        expect(env.DATABASE_URL).toBe("postgresql://db/fastploy");
        expect(env.BETTER_AUTH_URL).toBeUndefined();
    });

    it("rejects a configured empty or missing file", () => {
        expect(() => readSecret("TEST", { NODE_ENV: "production", TEST_FILE: writeSecretFile("\n") })).toThrow(
            "the file is empty",
        );
        expect(() => loadRuntimeEnvironment({ NODE_ENV: "production", POSTGRES_PASSWORD_FILE: "/missing" })).toThrow(
            "POSTGRES_PASSWORD_FILE",
        );
    });

    it("requires delivery configuration in production", () => {
        expect(() => validatePlatformConfig({ ...complete, FP_SMTP_URL: "", FP_EMAIL_FROM: "" })).toThrow(
            "FP_SMTP_URL is not configured. Set FP_SMTP_URL or FP_SMTP_URL_FILE.",
        );
        expect(() => validatePlatformConfig({ ...complete, FP_EMAIL_FROM: "" })).toThrow("FP_EMAIL_FROM");
    });

    it("stops startup on an SMTP URL typo alongside the other problems", () => {
        const failure = (() => {
            try {
                validatePlatformConfig({ ...complete, PUBLIC_URL: "", FP_SMTP_URL: "stmp://smtp.example.com" });
            } catch (error) {
                return error instanceof Error ? error.message : String(error);
            }
            return undefined;
        })();

        expect(failure).toContain("PUBLIC_URL");
        expect(failure).toContain("FP_SMTP_URL must be an smtp:// or smtps:// URL.");
        expect(failure).not.toContain("stmp://");
    });
});

describe("zeeliVaultOrigin", () => {
    const origin = (value?: string) => zeeliVaultOrigin({ ...complete, FP_ZEELI_VAULT_URL: value });

    it("defaults to the hosted Vault and keeps only the origin", () => {
        expect(origin()).toBe("https://vault.zeeli.dev");
        expect(origin(" ")).toBe("https://vault.zeeli.dev");
        expect(origin("https://vault.example.com/app/")).toBe("https://vault.example.com");
    });

    it("accepts plain HTTP only for a Vault on this machine", () => {
        expect(origin("http://localhost:8787")).toBe("http://localhost:8787");
        expect(origin("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
        for (const value of ["http://vault.example.com", "ftp://vault.example.com", "vault.example.com"]) {
            expect(() => origin(value)).toThrow("FP_ZEELI_VAULT_URL must be");
        }
        expect(() => validatePlatformConfig({ ...complete, FP_ZEELI_VAULT_URL: "http://vault.example.com" })).toThrow(
            "FP_ZEELI_VAULT_URL",
        );
    });
});

describe("processRole", () => {
    it("runs everything in one process unless FP_ROLE names a part", () => {
        expect(processRole({})).toBe("all");
        expect(processRole({ FP_ROLE: " " })).toBe("all");
        expect(processRole({ FP_ROLE: "worker" })).toBe("worker");
        expect(processRole({ FP_ROLE: " api " })).toBe("api");
        expect(processRole({ FP_ROLE: "migrate" })).toBe("migrate");
    });

    it("refuses a role it does not know instead of starting nothing", () => {
        expect(() => processRole({ FP_ROLE: "workers" })).toThrow(
            "FP_ROLE must be one of all, api, worker, migrate, not workers.",
        );
    });
});

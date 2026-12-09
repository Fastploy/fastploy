import path from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function requireEnvironment(environment, keys) {
    const missing = keys.filter((key) => !environment[key]?.trim());
    if (missing.length > 0) {
        throw new Error(`Missing required development environment variables: ${missing.join(", ")}`);
    }
}

/** The development secrets of a checkout without Zeeli Vault: a copy of .env.example, ignored by Git. */
export const envFile = path.join(projectRoot, ".env");

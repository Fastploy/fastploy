import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { envFile, projectRoot } from "./root-env.mjs";

// Secrets this setup generates, into .env when the checkout has one, else into Zeeli Vault. The other values come
// from external services (Cloudflare, GitHub App, SMTP) and are stored by hand; constants live in .env.development.
export const generatedSecrets = [
    "BETTER_AUTH_SECRET",
    "FP_ENCRYPTION_KEY",
    "FP_AGENT_GATEWAY_KEY",
    "FP_DEV_ACCOUNT_PASSWORD",
    "FP_PLATFORM_BOOTSTRAP_TOKEN",
];

const rotationFlags = {
    "--reset-development-account": "FP_DEV_ACCOUNT_PASSWORD",
    "--rotate-platform-bootstrap-token": "FP_PLATFORM_BOOTSTRAP_TOKEN",
};

function runVault(args, input) {
    const result = spawnSync("zeeli-vault", args, {
        cwd: projectRoot,
        encoding: "utf8",
        input,
        stdio: ["pipe", "pipe", "inherit"],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`zeeli-vault ${args[0]} failed with exit code ${result.status}.`);
    return result.stdout;
}

/** Generates missing secrets and those named in `rotate`. Reads only names, never values. */
export function setupDevelopmentEnvironment(rotate = [], vault = runVault) {
    const listed = JSON.parse(vault(["list", "development", "--state", "set", "--json"]));
    const stored = new Set(listed.items.map(({ name }) => name));
    const names = generatedSecrets.filter((name) => rotate.includes(name) || !stored.has(name));
    for (const name of names) {
        vault(["set", "development", name, "--stdin"], randomBytes(32).toString("base64url"));
    }
    console.log(
        names.length > 0
            ? `Stored ${names.join(", ")} in Zeeli Vault without printing values.`
            : "Zeeli Vault already holds every generated development secret.",
    );
    return names;
}

/** Writes missing and rotated secrets into the .env file, keeping its other lines. Prints names only. */
export function setupEnvFile(rotate = [], file = envFile) {
    let text = readFileSync(file, "utf8");
    const stored = parseEnv(text);
    const names = generatedSecrets.filter((name) => rotate.includes(name) || !stored[name]);
    for (const name of names) {
        const line = `${name}=${randomBytes(32).toString("base64url")}`;
        const existing = new RegExp(`^${name}=.*$`, "m");
        text = existing.test(text) ? text.replace(existing, () => line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
    }
    writeFileSync(file, text);
    chmodSync(file, 0o600);
    console.log(
        names.length > 0
            ? `Stored ${names.join(", ")} in .env without printing values.`
            : ".env already holds every generated development secret.",
    );
    return names;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const rotate = Object.entries(rotationFlags)
        .filter(([flag]) => process.argv.includes(flag))
        .map(([, name]) => name);
    if (existsSync(envFile)) setupEnvFile(rotate);
    else setupDevelopmentEnvironment(rotate);
}

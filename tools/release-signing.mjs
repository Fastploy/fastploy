#!/usr/bin/env node
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signedByFastploy } from "../integrations/deploy-action/release-signature.mjs";

/**
 * Release signing. The Release workflow signs release.json, which pins every binary Server Agents install, and the
 * CLI's latest.json with the Ed25519 key in its RELEASE_SIGNING_KEY secret. Agents, the CLI and the deploy action
 * verify the signature with the public keys they embed, so the control plane that serves the files cannot forge it.
 */

/**
 * The files that embed the trusted public keys: the Agent's, which checks its updates and the Server bundle with them,
 * the one the deploy action and the CLI share, and the Server installer's (`install.sh`). The release build checks its
 * signature against the first.
 */
export const PUBLIC_KEY_FILES = [
    "agent/internal/release/release.go",
    "integrations/deploy-action/release-signature.mjs",
    "src/api/agent/v1/install-script.ts",
];

/** A raw 32-byte Ed25519 public key in standard base64, the form every embedding file uses. */
const PUBLIC_KEY = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/=])/g;

export const publicKeysIn = (source) => source.match(PUBLIC_KEY) ?? [];

export function signBytes(bytes, privateKeyPem) {
    return sign(null, bytes, createPrivateKey(privateKeyPem)).toString("base64");
}

/**
 * Writes FILE.sig when `keyFile` holds a private key, and returns whether it did. The build mounts the key there
 * from the RELEASE_SIGNING_KEY secret; development and pull request builds have none and stay unsigned, which
 * Agents and the CLI refuse. A key whose signature the Agent being built would not accept fails the build, so a
 * release never ships Agents that cannot verify it.
 */
export async function signReleaseFile(file, { keyFile, repository }) {
    const privateKey = keyFile ? (await fs.readFile(keyFile, "utf8").catch(() => "")).trim() : "";
    if (!privateKey) {
        console.log(`No release signing key, so ${path.basename(file)} is unsigned; Agents and the CLI refuse it.`);
        return false;
    }
    const bytes = await fs.readFile(file);
    const signature = signBytes(bytes, privateKey);
    const trusted = publicKeysIn(await fs.readFile(path.join(repository, PUBLIC_KEY_FILES[0]), "utf8"));
    if (!signedByFastploy(bytes, signature, trusted)) {
        throw new Error(
            `RELEASE_SIGNING_KEY does not match a public key in ${PUBLIC_KEY_FILES[0]}. Add its public key to every file in PUBLIC_KEY_FILES of tools/release-signing.mjs.`,
        );
    }
    await fs.writeFile(`${file}.sig`, `${signature}\n`);
    return true;
}

/** Creates a key pair: the private key goes to FILE, readable only by its owner, and the public key is printed. */
export async function generateKeyPair(file) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    await fs.writeFile(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
    return Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [command, file] = process.argv.slice(2);
    if (command !== "keygen" || !file) throw new Error("Usage: node tools/release-signing.mjs keygen PRIVATE_KEY_FILE");
    const publicKey = await generateKeyPair(path.resolve(file));
    console.log(
        [
            `Wrote the private key to ${file}. Store it as the RELEASE_SIGNING_KEY secret of the environment release, then delete the file:`,
            `  gh secret set RELEASE_SIGNING_KEY --repo Fastploy/fastploy --env release < ${file}`,
            "",
            "Add this public key to the trusted list in each of these files:",
            ...PUBLIC_KEY_FILES.map((name) => `  ${name}`),
            "",
            `  ${publicKey}`,
        ].join("\n"),
    );
}

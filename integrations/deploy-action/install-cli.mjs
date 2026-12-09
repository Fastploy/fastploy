#!/usr/bin/env node
// Installs the Fastploy CLI that FASTPLOY_URL serves, only when Fastploy's release key signed it. The public keys
// live in release-signature.mjs beside it, which you pin by commit, not on the server: a compromised control plane cannot get a CLI it
// made into your workflow. Run it by hand to verify a first install the same way:
//   FASTPLOY_URL=https://app.fastploy.com node install-cli.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_PUBLIC_KEYS, signedByFastploy } from "./release-signature.mjs";

const ATTEMPTS = 4;

class ServerError extends Error {}

async function fetchOnce(url) {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120_000) });
    if (response.status >= 500 || response.status === 429) throw new ServerError(`${url} answered ${response.status}`);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
}

/** A GET, tried again with a growing wait after a network error or a 5xx or 429 answer; a 404 fails at once. */
async function download(url, retryDelayMs) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fetchOnce(url);
        } catch (error) {
            const transient =
                error instanceof ServerError || error.name === "TypeError" || error.name === "TimeoutError";
            if (!transient || attempt === ATTEMPTS) throw error;
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs * 2 ** (attempt - 1)));
        }
    }
}

/** The latest CLI release at `origin` and its tarball, after checking the signature and then the checksum. */
export async function verifiedRelease(origin, keys = RELEASE_PUBLIC_KEYS, { retryDelayMs = 2_000 } = {}) {
    const [manifest, signature] = await Promise.all([
        download(`${origin}/cli/latest.json`, retryDelayMs),
        download(`${origin}/cli/latest.json.sig`, retryDelayMs).catch(() => Buffer.alloc(0)),
    ]);
    if (!signedByFastploy(manifest, signature.toString("utf8"), keys)) {
        throw new Error("the release is not signed with Fastploy's release key");
    }
    const release = JSON.parse(manifest.toString("utf8"));
    if (
        !/^\d+\.\d+\.\d+$/.test(release.version) ||
        !/^[a-f0-9]{64}$/.test(release.sha256) ||
        release.file !== `fastploy-${release.version}-${release.sha256}.tgz`
    ) {
        throw new Error("the release manifest is invalid");
    }
    const tarball = await download(`${origin}/cli/${release.file}`, retryDelayMs);
    if (createHash("sha256").update(tarball).digest("hex") !== release.sha256) {
        throw new Error("the download does not match its signed checksum");
    }
    return { release, tarball };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const origin = (process.env.FASTPLOY_URL || "https://app.fastploy.com").replace(/\/+$/, "");
    const directory = mkdtempSync(path.join(tmpdir(), "fastploy-cli-"));
    try {
        if (!origin.startsWith("https://")) throw new Error(`${origin} is not an https:// address`);
        const { release, tarball } = await verifiedRelease(origin);
        const file = path.join(directory, release.file);
        writeFileSync(file, tarball);
        execFileSync("npm", ["install", "--global", "--ignore-scripts", "--no-audit", "--no-fund", file], {
            stdio: ["ignore", "inherit", "inherit"],
        });
        console.log(`Installed the Fastploy CLI ${release.version}, signed by Fastploy.`);
    } catch (error) {
        console.error(`Fastploy CLI install failed: ${error.message}`);
        process.exitCode = 1;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

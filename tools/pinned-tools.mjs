#!/usr/bin/env node
/**
 * Command-line tools the checks download rather than expect on the machine, each pinned by version and by the SHA-256
 * of every platform's archive, so CI runners and laptops run the same build:
 *
 *   node tools/pinned-tools.mjs openapi-breaking BASE   fails a breaking change to the REST API against BASE's document
 *   node tools/pinned-tools.mjs actionlint              checks the GitHub workflows
 *
 * gitleaks is installed the same way by tools/open-source-check.mjs --gitleaks.
 *
 * Archives come from each tool's GitHub release and are kept, verified, under RUNNER_TOOL_CACHE on a runner and
 * ~/.fastploy/tools elsewhere.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Each tool's release archives by Node's platform and architecture. oasdiff ships one universal macOS build. */
export const PINS = {
    oasdiff: {
        version: "1.39.0",
        url: (version, asset) => `https://github.com/oasdiff/oasdiff/releases/download/v${version}/${asset}`,
        assets: {
            "linux-x64": [
                "oasdiff_1.39.0_linux_amd64.tar.gz",
                "71a85930728f367a2086077b7ae1411319421549d18473a3e8258b6451520433",
            ],
            "linux-arm64": [
                "oasdiff_1.39.0_linux_arm64.tar.gz",
                "481db7d891d916f13df277b2ef8bbb95477702827710e49fe22cef69c359c780",
            ],
            "darwin-arm64": [
                "oasdiff_1.39.0_darwin_all.tar.gz",
                "fe88d9950324d3b0ebeaf8e0d3a210b64cb099a0f55fce5ee5a22b276df0eac4",
            ],
            "darwin-x64": [
                "oasdiff_1.39.0_darwin_all.tar.gz",
                "fe88d9950324d3b0ebeaf8e0d3a210b64cb099a0f55fce5ee5a22b276df0eac4",
            ],
        },
    },
    gitleaks: {
        version: "8.30.1",
        url: (version, asset) => `https://github.com/gitleaks/gitleaks/releases/download/v${version}/${asset}`,
        assets: {
            "linux-x64": [
                "gitleaks_8.30.1_linux_x64.tar.gz",
                "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
            ],
            "linux-arm64": [
                "gitleaks_8.30.1_linux_arm64.tar.gz",
                "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
            ],
            "darwin-arm64": [
                "gitleaks_8.30.1_darwin_arm64.tar.gz",
                "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
            ],
            "darwin-x64": [
                "gitleaks_8.30.1_darwin_x64.tar.gz",
                "dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709",
            ],
        },
    },
    actionlint: {
        version: "1.7.12",
        url: (version, asset) => `https://github.com/rhysd/actionlint/releases/download/v${version}/${asset}`,
        assets: {
            "linux-x64": [
                "actionlint_1.7.12_linux_amd64.tar.gz",
                "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
            ],
            "linux-arm64": [
                "actionlint_1.7.12_linux_arm64.tar.gz",
                "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
            ],
            "darwin-arm64": [
                "actionlint_1.7.12_darwin_arm64.tar.gz",
                "aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f",
            ],
            "darwin-x64": [
                "actionlint_1.7.12_darwin_amd64.tar.gz",
                "5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644",
            ],
        },
    },
};

/** Where a tool's verified binary lives on this machine. */
export function toolDirectory(name, options = {}) {
    const { env = process.env, platform = process.platform, arch = process.arch, pins = PINS } = options;
    const root = env.RUNNER_TOOL_CACHE ?? path.join(os.homedir(), ".fastploy", "tools");
    return path.join(root, `fastploy-${name}-${pins[name].version}-${platform}-${arch}`);
}

/** The file at the URL, tried three times: GitHub's release downloads sometimes drop a connection. */
async function download(url, fetchImpl, sleep = delay) {
    for (let attempt = 1; ; attempt++) {
        try {
            const response = await fetchImpl(url, { signal: AbortSignal.timeout(120_000) });
            if (!response.ok) throw new Error(`Downloading ${url} failed: HTTP ${response.status}.`);
            return Buffer.from(await response.arrayBuffer());
        } catch (error) {
            if (attempt === 3) throw error;
            await sleep(attempt * 5000);
        }
    }
}

const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Whether the directory holds the binary its `verified` file records, byte for byte. */
function verified(directory, binary) {
    try {
        const [, binarySha] = readFileSync(path.join(directory, "verified"), "utf8").trim().split("\n");
        return Boolean(binarySha) && sha256Of(readFileSync(binary)) === binarySha;
    } catch {
        return false;
    }
}

/**
 * The tool's binary, downloaded and checked against its pinned SHA-256 the first time. It is unpacked into a
 * directory of this process's own and renamed into place, so two checks that install it at once never see half a
 * tool; its `verified` file records the binary's SHA-256, which every later use checks again before running it.
 */
export async function installTool(name, options = {}) {
    const { platform = process.platform, arch = process.arch, fetchImpl = fetch, extract = extractBinary } = options;
    const pin = (options.pins ?? PINS)[name];
    const [asset, sha256] = pin.assets[`${platform}-${arch}`] ?? [];
    if (!asset) throw new Error(`No pinned ${name} build for ${platform}-${arch}.`);
    const directory = toolDirectory(name, options);
    const binary = path.join(directory, name);
    if (verified(directory, binary)) return binary;
    const partial = `${directory}.partial-${process.pid}-${Math.random().toString(36).slice(2)}`;
    mkdirSync(partial, { recursive: true });
    try {
        const archive = await download(pin.url(pin.version, asset), fetchImpl, options.sleep);
        const actual = sha256Of(archive);
        if (actual !== sha256) throw new Error(`${asset} has SHA-256 ${actual}, not the pinned ${sha256}.`);
        writeFileSync(path.join(partial, asset), archive);
        extract(path.join(partial, asset), partial, name);
        const binarySha = sha256Of(readFileSync(path.join(partial, name)));
        writeFileSync(path.join(partial, "verified"), `${sha256}\n${binarySha}\n`);
        rmSync(directory, { recursive: true, force: true });
        try {
            renameSync(partial, directory);
        } catch (error) {
            // Another check installed it in the meantime; its copy serves as long as it verifies.
            if (!verified(directory, binary)) throw error;
        }
    } finally {
        rmSync(partial, { recursive: true, force: true });
    }
    return binary;
}

function extractBinary(archive, directory, name) {
    execFileSync("tar", ["-xzf", archive, "-C", directory, name], { stdio: "inherit" });
}

/** The committed OpenAPI document, which moved from src/server/api/v1 with the handlers; an older base has it there. */
export const OPENAPI_DOCUMENTS = ["src/api/v1/openapi.yaml", "src/server/api/v1/openapi.yaml"];

/** The path of the OpenAPI document at `base`, or undefined when the base has none. */
export function baseDocument(base, exists) {
    return OPENAPI_DOCUMENTS.find((candidate) => exists(`${base}:${candidate}`));
}

const gitObjectExists = (object) => {
    try {
        execFileSync("git", ["cat-file", "-e", object], { cwd: ROOT, stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
};

async function openapiBreaking(base) {
    const document = baseDocument(base, gitObjectExists);
    if (!document) throw new Error(`${base} has no committed OpenAPI document at ${OPENAPI_DOCUMENTS.join(" or ")}.`);
    const oasdiff = await installTool("oasdiff");
    const directory = path.join(os.tmpdir(), `fastploy-openapi-${process.pid}`);
    mkdirSync(directory, { recursive: true });
    const before = path.join(directory, "base-openapi.yaml");
    writeFileSync(before, execFileSync("git", ["show", `${base}:${document}`], { cwd: ROOT }));
    try {
        execFileSync(oasdiff, ["breaking", before, OPENAPI_DOCUMENTS[0], "--fail-on", "ERR"], {
            cwd: ROOT,
            stdio: "inherit",
        });
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

async function actionlint() {
    execFileSync(await installTool("actionlint"), [], { cwd: ROOT, stdio: "inherit" });
}

if (import.meta.main) {
    const [command, base] = process.argv.slice(2);
    try {
        if (command === "openapi-breaking" && base) await openapiBreaking(base);
        else if (command === "actionlint") await actionlint();
        else throw new Error("Usage: node tools/pinned-tools.mjs openapi-breaking BASE | actionlint");
    } catch (error) {
        console.error(error.status === undefined ? error.message : `${command} failed.`);
        process.exitCode = 1;
    }
}

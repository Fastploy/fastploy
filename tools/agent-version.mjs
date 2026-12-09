#!/usr/bin/env node
/**
 * The Agent version is computed, not raised by hand. agent/version.json records the version the last release gave the
 * Agents and a SHA-256 of everything that goes into their binaries and the Server bundle they install: the Agent's Go
 * sources, fastploy-proxy's, the Dockerfile's whole agent-builder stage, its Go image and build flags, and
 * setup/server-bundle/ (the bundle takes the Agent's version, so one version line covers both). When a push to main
 * releases, tools/bump-release.mjs runs `next` on that commit against its own record, which is the last release's: when
 * the inputs changed since the recorded hash, the Agents take the new release's platform version, and the release
 * commit carries the new file; otherwise the file stays and the Agents keep their version. The release build runs
 * `check`, so a release whose Agent inputs differ from the recorded hash fails instead of shipping new binaries under
 * an old version.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertAgentVersion, assertReleaseVersion, assertVersionAdvance } from "./release-manifest.mjs";

export const AGENT_VERSION_FILE = "agent/version.json";

/** Files under agent/ that never reach a Server: the version record, tests, fixtures, and the control plane's gateway. */
const NOT_IN_AGENT_BINARIES =
    /^agent\/(version\.json$|.*_test\.go$|(.*\/)?testdata\/|cmd\/fastploy-agent-gateway\/|internal\/gateway\/)/;

/**
 * The Dockerfile's agent-builder stage, from its FROM line to the next stage: a new Go image, build flag or build step
 * changes the Agent binaries.
 */
export function agentBuilderStage(dockerfile) {
    const lines = (dockerfile ?? "").split("\n");
    const start = lines.findIndex((line) => /^FROM\s+(?:--\S+\s+)*\S+\s+AS\s+agent-builder\s*$/i.test(line));
    if (start === -1) return undefined;
    const end = lines.findIndex((line, index) => index > start && /^FROM\s/i.test(line));
    return `${lines
        .slice(start, end === -1 ? undefined : end)
        .join("\n")
        .trimEnd()}\n`;
}

/** The Server bundle's source, which tools/server-bundle.mjs builds into each release under the Agent's version. */
const BUNDLE_SOURCE = "setup/server-bundle/";

/** fastploy-proxy's sources, which the bundle pins under the Agent's version; its tests never reach a Server. */
const PROXY_SOURCE = /^proxy\/(?!.*(_test\.go$|\/testdata\/))/;

export const isAgentInput = (file) =>
    (file.startsWith("agent/") && !NOT_IN_AGENT_BINARIES.test(file)) ||
    file.startsWith(BUNDLE_SOURCE) ||
    PROXY_SOURCE.test(file);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** One hash over each input's path and content, in path order, and the agent-builder stage. */
export function agentInputsSha256(files, builderStage) {
    if (!builderStage) throw new Error("The Dockerfile has no agent-builder stage.");
    const lines = files
        .filter(({ file }) => isAgentInput(file))
        .sort((a, b) => (a.file < b.file ? -1 : 1))
        .map(({ file, bytes }) => `${sha256(bytes)}  ${file}\n`);
    return sha256(`${lines.join("")}agent-builder stage\n${builderStage}`);
}

export function parseAgentVersionFile(text) {
    const value = JSON.parse(text);
    assertAgentVersion(value?.version);
    if (!/^[a-f0-9]{64}$/.test(value.inputsSha256)) throw new Error(`${AGENT_VERSION_FILE} needs an inputsSha256.`);
    return { version: value.version, inputsSha256: value.inputsSha256 };
}

export function formatAgentVersionFile({ version, inputsSha256 }) {
    const comment = "Written by tools/agent-version.mjs on each release commit. Do not edit by hand.";
    return `${JSON.stringify({ $comment: comment, version, inputsSha256 }, null, 4)}\n`;
}

/**
 * What the release of `platformVersion` records: the same file when the Agent inputs did not change, so Servers are
 * not asked to update, and otherwise the platform version with the new hash. The version only ever rises.
 */
export function nextAgentVersion(recorded, inputsSha256, platformVersion) {
    assertReleaseVersion(platformVersion);
    if (recorded.inputsSha256 === inputsSha256) return recorded;
    assertVersionAdvance(recorded.version, platformVersion);
    return { version: platformVersion, inputsSha256 };
}

/** The tracked files of `repository` and their content in its working tree. */
function readAgentInputs(repository) {
    const tracked = execFileSync("git", ["ls-files", "-z", "--", "agent", "proxy", BUNDLE_SOURCE], {
        cwd: repository,
        encoding: "utf8",
    });
    const files = tracked
        .split("\0")
        .filter(isAgentInput)
        .map((file) => ({ file, bytes: readFileSync(path.join(repository, file)) }));
    const dockerfile = readFileSync(path.join(repository, "Dockerfile"), "utf8");
    return agentInputsSha256(files, agentBuilderStage(dockerfile));
}

export const readRecordedAgentVersion = (repository) =>
    parseAgentVersionFile(readFileSync(path.join(repository, AGENT_VERSION_FILE), "utf8"));

function check(repository) {
    const recorded = readRecordedAgentVersion(repository);
    if (readAgentInputs(repository) !== recorded.inputsSha256) {
        throw new Error(
            `The Agent sources differ from the hash in ${AGENT_VERSION_FILE}, so these binaries would ship as Agent ${recorded.version}. The release commit records the new hash (tools/bump-release.mjs): release from main again.`,
        );
    }
    console.log(`Agent ${recorded.version} matches its recorded sources.`);
}

/** The record to compare with: the last release's, from `--recorded FILE`, or this checkout's own. */
function next(repository, platformVersion, args) {
    const file = args.includes("--recorded") ? args[args.indexOf("--recorded") + 1] : undefined;
    const recorded = file ? parseAgentVersionFile(readFileSync(file, "utf8")) : readRecordedAgentVersion(repository);
    process.stdout.write(
        formatAgentVersionFile(nextAgentVersion(recorded, readAgentInputs(repository), platformVersion)),
    );
}

const commands = {
    check: (repository) => check(repository),
    next: (repository, [version, ...args]) => next(repository, version ?? "", args),
    version: (repository) => console.log(readRecordedAgentVersion(repository).version),
};

if (import.meta.main) {
    const command = commands[process.argv[2]];
    if (!command) {
        throw new Error("Usage: node tools/agent-version.mjs check|next PLATFORM_VERSION [--recorded FILE]|version");
    }
    command(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), process.argv.slice(3));
}

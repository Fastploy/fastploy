#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readRecordedAgentVersion } from "./agent-version.mjs";
import {
    assertConventionalTitle,
    assertReleaseVersion,
    createReleaseManifest,
    RELEASE_ARTIFACTS,
} from "./release-manifest.mjs";
import { signReleaseFile } from "./release-signing.mjs";
import { writeBundle, writeRuntime } from "./server-bundle.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = async (file) => JSON.parse(await fs.readFile(path.join(repository, file), "utf8"));

async function checkVersions() {
    return assertReleaseVersion((await readJson("package.json")).version);
}

/** The Agent binaries in `artifacts`, with the identity an update compares: the Agent version. */
async function describeArtifacts(artifactsDirectory, sourceSha) {
    const { version } = readRecordedAgentVersion(repository);
    const artifacts = {};
    for (const [name, identity] of Object.entries(RELEASE_ARTIFACTS)) {
        const bytes = await fs.readFile(path.join(artifactsDirectory, name));
        artifacts[name] = {
            ...identity,
            version,
            sourceSha,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            size: bytes.length,
        };
    }
    return artifacts;
}

/**
 * Completes the platform release in DIRECTORY, whose `artifacts` folder holds the Agent binaries: writes the runtime's
 * upstream programs beside them (downloaded and checked against the SHA-256 setup/server-bundle/ pins), the Server
 * bundle (tools/server-bundle.mjs) and release.json, and signs release.json with the key in RELEASE_SIGNING_KEY_FILE
 * when there is one. The Dockerfile runs it, and the application registers the release from there. A build without
 * RELEASE_SOURCE_SHA, as in development, gets no release.json.
 */
async function manifest() {
    const directory = path.resolve(process.argv[3] ?? "");
    const sourceSha = process.env.RELEASE_SOURCE_SHA ?? "";
    if (!sourceSha) {
        console.log("No RELEASE_SOURCE_SHA, so this image carries no platform release.");
        return;
    }
    const version = await checkVersions();
    await writeRuntime(repository, directory);
    const agentVersion = readRecordedAgentVersion(repository).version;
    const release = createReleaseManifest({
        version,
        sourceSha,
        artifacts: await describeArtifacts(path.join(directory, "artifacts"), sourceSha),
        bundle: await writeBundle(repository, directory, { version: agentVersion, issuedAt: new Date() }),
    });
    await fs.writeFile(path.join(directory, "release.json"), `${JSON.stringify(release, null, 4)}\n`);
    await signReleaseFile(path.join(directory, "release.json"), {
        keyFile: process.env.RELEASE_SIGNING_KEY_FILE,
        repository,
    });
}

const commands = {
    // Pull requests check that package.json holds the stable version a release needs.
    versions: async () => console.log(`package.json is at ${await checkVersions()}.`),
    title: () => assertConventionalTitle(process.env.PR_TITLE ?? ""),
    manifest,
};
const command = commands[process.argv[2]];
if (!command) throw new Error("Usage: node tools/release.mjs versions|title|manifest DIRECTORY");
await command();

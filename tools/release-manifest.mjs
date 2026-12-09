import { createHash } from "node:crypto";

export const RELEASE_ARTIFACTS = {
    "fastploy-agent-linux-amd64": { component: "compute", architecture: "amd64" },
    "fastploy-agent-linux-arm64": { component: "compute", architecture: "arm64" },
};
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function assertReleaseVersion(version) {
    if (!VERSION.test(version ?? "")) throw new Error("The release version must be a stable semantic version");
    return version;
}

export function assertVersionAdvance(previous, next) {
    assertReleaseVersion(previous);
    assertReleaseVersion(next);
    const before = previous.split(".").map(BigInt);
    const after = next.split(".").map(BigInt);
    for (let index = 0; index < 3; index++) {
        if (after[index] > before[index]) return;
        if (after[index] < before[index]) break;
    }
    throw new Error("Release version must increase");
}

export function assertConventionalTitle(title) {
    if (!/^(feat|fix|perf|refactor|docs|test|build|ci|chore|revert)(\([a-z0-9._/-]+\))?!?: \S[^\r\n]*$/.test(title)) {
        throw new Error("Use a Conventional Commit PR title, for example fix(logs): resume interrupted streams");
    }
}

function validateArtifactIdentity(artifact, expected) {
    if (artifact.component !== expected.component || artifact.architecture !== expected.architecture) {
        throw new Error("Release artifact identity does not match its filename");
    }
    if (!/^[a-f0-9]{64}$/.test(artifact.sha256)) throw new Error("Release artifact checksum is required");
    if (!Number.isSafeInteger(artifact.size) || artifact.size <= 0) throw new Error("Release artifact size is invalid");
    if (!/^[a-f0-9]{40}$/.test(artifact.sourceSha)) throw new Error("Release artifact source SHA is required");
}

/** Agents carry their own version, which tools/agent-version.mjs computes and agent/version.json records. */
export function assertAgentVersion(version) {
    if (typeof version !== "string" || !VERSION.test(version)) {
        throw new Error("The Agent version in agent/version.json must be a stable semantic version");
    }
    return version;
}

function validateArtifactVersion(artifact, sourceSha) {
    assertAgentVersion(artifact.version);
    if (artifact.sourceSha !== sourceSha) throw new Error("Agent artifact source does not match the release");
}

function validateArtifacts(artifacts, sourceSha) {
    const names = Object.keys(artifacts ?? {}).sort();
    if (JSON.stringify(names) !== JSON.stringify(Object.keys(RELEASE_ARTIFACTS).sort())) {
        throw new Error("Release binary artifact set is incomplete");
    }
    for (const [name, expected] of Object.entries(RELEASE_ARTIFACTS)) {
        const artifact = artifacts[name];
        if (!artifact || typeof artifact !== "object") throw new Error("Release artifact metadata is missing");
        validateArtifactIdentity(artifact, expected);
        validateArtifactVersion(artifact, sourceSha);
    }
}

/**
 * The Server bundle (tools/server-bundle.mjs) takes the Agent's version, and release.json pins its exact bytes, so the
 * one signature over release.json covers the Agent binaries and the bundle.
 */
function validateBundle(bundle, artifacts) {
    assertAgentVersion(bundle?.version);
    if (!/^[a-f0-9]{64}$/.test(bundle.sha256)) throw new Error("Server bundle checksum is required");
    if (bundle.version !== artifacts["fastploy-agent-linux-amd64"].version) {
        throw new Error("The Server bundle must carry the Agent's version");
    }
}

export function parseReleaseManifest(value) {
    if (value?.schemaVersion !== 1) throw new Error("Unsupported release manifest schema");
    assertReleaseVersion(value.version);
    if (!/^[a-f0-9]{40}$/.test(value.sourceSha)) throw new Error("Release source must be a full Git commit SHA");
    validateArtifacts(value.artifacts, value.sourceSha);
    validateBundle(value.bundle, value.artifacts);
    return value;
}

export function createReleaseManifest({ version, sourceSha, artifacts, bundle }) {
    const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
    return parseReleaseManifest({
        schemaVersion: 1,
        version,
        sourceSha,
        artifacts,
        bundle: { version: bundle.version, sha256: sha256(bundle.bytes) },
    });
}

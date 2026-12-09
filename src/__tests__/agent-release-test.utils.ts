import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
// The release build's own bundle, so the Go Agent reads the bundle.json tools/server-bundle.mjs writes.
import { createBundle, readBundleSource, shippedBinaries } from "../../tools/server-bundle.mjs";

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const ARCHITECTURES = ["amd64", "arm64"] as const;

/** The bytes of a test release's Agent binary for an architecture, which the Go contract tests stage. */
export const testAgentBinary = (version: string, architecture: string) =>
    Buffer.from(`fastploy-agent ${version} ${architecture}\n`);

/**
 * A platform release laid out as the image carries it in /app/release (tools/release.mjs): the Agent binaries, the
 * Server bundle built from setup/server-bundle/, and release.json signed with a key of its own, whose public half a test Agent trusts instead of Fastploy's. Returns that public key in
 * standard base64.
 */
export async function writeTestRelease(directory: string, version: string) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    for (const folder of ["artifacts", "bundle"]) await mkdir(path.join(directory, folder), { recursive: true });
    const artifacts = await writeTestArtifacts(directory, version);
    const bundleBytes = await writeTestBundle(directory, version);
    const release = Buffer.from(
        JSON.stringify({
            schemaVersion: 1,
            version,
            sourceSha: "a".repeat(40),
            artifacts,
            bundle: { version, sha256: sha256(bundleBytes) },
        }),
    );
    await writeFile(path.join(directory, "release.json"), release);
    await writeFile(path.join(directory, "release.json.sig"), `${signed(release, privateKey)}\n`);
    return Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
}

async function writeTestArtifacts(directory: string, version: string) {
    const artifacts: Record<string, unknown> = {};
    for (const architecture of ARCHITECTURES) {
        const bytes = testAgentBinary(version, architecture);
        const file = `fastploy-agent-linux-${architecture}`;
        await writeFile(path.join(directory, "artifacts", file), bytes);
        artifacts[file] = {
            component: "compute",
            architecture,
            version,
            sourceSha: "a".repeat(40),
            sha256: sha256(bytes),
            size: bytes.length,
        };
    }
    return artifacts;
}

async function writeTestBundle(directory: string, version: string) {
    const base = await readBundleSource(process.cwd());
    const binaries = Object.fromEntries(
        shippedBinaries(base).map((name) => [
            name,
            Object.fromEntries(
                ARCHITECTURES.map((a) => [
                    a,
                    name === "fastploy-agent" ? testAgentBinary(version, a) : Buffer.from(name),
                ]),
            ),
        ]),
    );
    // The runtime's binaries the bundle pins sit beside the Agent's, as the release build leaves them.
    for (const [name, files] of Object.entries(binaries)) {
        if (name === "fastploy-agent") continue;
        for (const [architecture, bytes] of Object.entries(files))
            await writeFile(path.join(directory, "artifacts", `${name}-linux-${architecture}`), bytes);
    }
    const bundle = createBundle({ base, version, issuedAt: new Date(), binaries });
    const bytes = Buffer.from(JSON.stringify(bundle));
    await writeFile(path.join(directory, "bundle/bundle.json"), bytes);
    return bytes;
}

const signed = (bytes: Buffer, key: KeyObject) => sign(null, bytes, key).toString("base64");

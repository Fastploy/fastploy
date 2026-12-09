import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import * as z from "zod";
import { PathUtils } from "../utils/path.utils";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/);
/** All production stores; anything else in the folder is left alone. */
const STABLE_VERSION = /^\d+\.\d+\.\d+$/;
const componentSchema = z.enum(["compute"]);
type ReleaseBinary = z.infer<typeof componentSchema>;
const artifactSchema = z.object({
    component: componentSchema,
    architecture: z.enum(["amd64", "arm64"]),
    version: z.string().min(1).max(64),
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
    sha256,
    size: z
        .number()
        .int()
        .positive()
        .max(128 * 1024 * 1024),
});
const releaseSchema = z.object({
    version,
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
    artifacts: z.record(z.string(), artifactSchema),
    /** Optional: older releases pin none. */
    bundle: z.object({ version: z.string().min(1).max(64), sha256 }).optional(),
});
const BUNDLE_DIRECTORY = "bundle";
const BUNDLE_FILE = "bundle.json";
/** A Server downloads them beside the bundle's files. */
const AGENT_FILE = /^fastploy-agent-linux-(amd64|arm64)$/;
/** Pinned in bundle.json's `runtime`; kept and served beside it. */
const RUNTIME_FILE = /^(fastploy-proxy|fastploy-init|containerd|containerd-shim-runc-v2|runc)-linux-(amd64|arm64)$/;
const bundleBinarySchema = z.object({ sha256, size: z.number().int().positive() });
const bundleRuntimeSchema = z.object({
    runtime: z
        .record(z.string(), z.object({ binaries: z.record(z.string(), bundleBinarySchema).default({}) }).loose())
        .default({}),
});

function runtimeBinaries(bundle: Buffer) {
    const { runtime } = bundleRuntimeSchema.parse(JSON.parse(bundle.toString("utf8")));
    return Object.entries(runtime).flatMap(([name, component]) =>
        Object.entries(component.binaries).map(([architecture, pin]) => ({
            file: `${name}-linux-${architecture}`,
            pin,
        })),
    );
}

function verifyPinned(bytes: Buffer, pin: z.infer<typeof bundleBinarySchema>) {
    if (bytes.length !== pin.size || digestOf(bytes) !== pin.sha256)
        throw new Error("Server bundle binary does not match its pin.");
}
/** Made by the Release workflow with a key this server never holds. */
const RELEASE_SIGNATURE = "release.json.sig";
const digestOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const isMissing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
/** Undefined for a file that is not there; any other failure, such as bytes that differ from their pin, is thrown. */
const unlessMissing = (error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
};

function artifactFilename(artifact: z.infer<typeof artifactSchema>) {
    const names = { compute: "fastploy-agent" };
    return `${names[artifact.component]}-linux-${artifact.architecture}`;
}

function assertArtifactIdentity(filename: string, artifact: z.infer<typeof artifactSchema>, sourceSha: string) {
    if (filename !== artifactFilename(artifact))
        throw new Error("Release artifact identity does not match its manifest.");
    if (artifact.sourceSha !== sourceSha) throw new Error("Release artifact identity does not match its manifest.");
    if (!/^\d+\.\d+\.\d+$/.test(artifact.version)) {
        throw new Error("Agent artifact version must be a stable semantic version.");
    }
}

function parseRelease(bytes: Buffer) {
    const release = releaseSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (Object.keys(release.artifacts).length !== 2) throw new Error("Release must contain both Agent binaries.");
    const versions: Partial<Record<ReleaseBinary, string>> = {};
    for (const [filename, artifact] of Object.entries(release.artifacts)) {
        assertArtifactIdentity(filename, artifact, release.sourceSha);
        versions[artifact.component] ??= artifact.version;
        if (versions[artifact.component] !== artifact.version) {
            throw new Error("Both architectures of a release binary must share one version.");
        }
    }
    return {
        ...release,
        /** Agents keep theirs until their sources change. */
        versions: versions as Record<ReleaseBinary, string>,
        manifestSha256: createHash("sha256").update(bytes).digest("hex"),
    };
}

function verifyArtifact(bytes: Buffer, artifact: z.infer<typeof artifactSchema>) {
    if (bytes.length !== artifact.size || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) {
        throw new Error("Release artifact bytes do not match the immutable manifest.");
    }
}

class PlatformArtifactService {
    private releaseDirectory(platformVersion: string) {
        return path.join(PathUtils.internalDataRoot, "platform-releases", version.parse(platformVersion));
    }

    async readRelease(platformVersion: string) {
        const release = parseRelease(await readFile(path.join(this.releaseDirectory(platformVersion), "release.json")));
        if (release.version !== platformVersion) throw new Error("Stored platform release identity differs.");
        return release;
    }

    async readArtifact(platformVersion: string, component: ReleaseBinary, architecture: string) {
        const release = await this.readRelease(platformVersion);
        const artifact = Object.values(release.artifacts).find(
            (entry) => entry.component === component && entry.architecture === architecture,
        );
        if (!artifact) throw new Error("This release has no Agent artifact for the Server architecture.");
        const bytes = await readFile(
            path.join(this.releaseDirectory(platformVersion), "artifacts", artifactFilename(artifact)),
        );
        verifyArtifact(bytes, artifact);
        return { artifact, bytes };
    }

    /**
     * Server Agents verify it with their embedded release key before downloading a binary; a release built without the
     * signing key has no signature, and they refuse it.
     */
    async readSignedRelease(platformVersion: string) {
        const directory = this.releaseDirectory(platformVersion);
        const [release, signature] = await Promise.all([
            readFile(path.join(directory, "release.json")),
            readFile(path.join(directory, RELEASE_SIGNATURE), "utf8").catch(() => undefined),
        ]);
        return { release: release.toString("base64"), releaseSignature: signature?.trim() };
    }

    /**
     * Each verified against the release's pins first. Undefined for any other file, a release without it, one never
     * registered, or a file its registered copy lacks.
     */
    async readReleaseFile(platformVersion: string, file: string): Promise<Buffer | undefined> {
        if (!version.safeParse(platformVersion).success) return undefined;
        const directory = this.releaseDirectory(platformVersion);
        if (file === "release.json" || file === RELEASE_SIGNATURE) {
            return readFile(path.join(directory, file)).catch(() => undefined);
        }
        const release = await this.readRelease(platformVersion).catch(() => undefined);
        if (!release) return undefined;
        const architecture = AGENT_FILE.exec(file)?.[1];
        if (architecture) {
            const agent = await this.readArtifact(platformVersion, "compute", architecture).catch(unlessMissing);
            return agent?.bytes;
        }
        if ((file !== BUNDLE_FILE && !RUNTIME_FILE.test(file)) || !release.bundle) return undefined;
        const bundle = await readFile(path.join(directory, BUNDLE_DIRECTORY, BUNDLE_FILE)).catch(unlessMissing);
        if (bundle && digestOf(bundle) !== release.bundle.sha256)
            throw new Error("Stored Server bundle does not match its release.");
        if (!bundle || file === BUNDLE_FILE) return bundle;
        const pinned = runtimeBinaries(bundle).find((binary) => binary.file === file);
        if (!pinned) return undefined;
        const bytes = await readFile(path.join(directory, BUNDLE_DIRECTORY, file)).catch(unlessMissing);
        if (bytes) verifyPinned(bytes, pinned.pin);
        return bytes;
    }

    async readCurrentRelease() {
        const manifestFile = process.env.FP_RELEASE_MANIFEST_FILE;
        if (!manifestFile) throw new Error("This control plane has no verified platform release bundle mounted.");
        return parseRelease(await readFile(manifestFile));
    }

    /**
     * Every control-plane backup would otherwise carry them. Without a mounted release, as in development, it keeps
     * everything. Returns the versions it deleted.
     */
    async pruneReleases(inUse: string[]): Promise<string[]> {
        const current = await this.readCurrentRelease().catch(() => undefined);
        if (!current) return [];
        const keep = new Set([current.version, ...inUse]);
        const root = path.join(PathUtils.internalDataRoot, "platform-releases");
        const stored = await readdir(root).catch(() => [] as string[]);
        const removed = stored.filter((name) => STABLE_VERSION.test(name) && !keep.has(name));
        for (const name of removed) await rm(path.join(root, name), { recursive: true, force: true });
        return removed;
    }

    async registerCurrentRelease() {
        const manifestFile = process.env.FP_RELEASE_MANIFEST_FILE;
        if (!manifestFile) throw new Error("This control plane has no verified platform release bundle mounted.");
        const bytes = await readFile(manifestFile);
        const release = parseRelease(bytes);
        const destination = this.releaseDirectory(release.version);
        try {
            const existing = await this.readRelease(release.version);
            if (existing.manifestSha256 !== release.manifestSha256)
                throw new Error("Platform release version is immutable.");
            return existing;
        } catch (error) {
            if (!isMissing(error)) throw error;
        }
        const temporary = `${destination}.${randomUUID()}`;
        await mkdir(path.join(temporary, "artifacts"), { recursive: true, mode: 0o700 });
        try {
            await this.copyArtifacts(path.dirname(manifestFile), temporary, release);
            await this.copyBundle(path.dirname(manifestFile), temporary, release);
            const signature = await readFile(path.join(path.dirname(manifestFile), RELEASE_SIGNATURE)).catch(
                () => undefined,
            );
            if (signature) await writeFile(path.join(temporary, RELEASE_SIGNATURE), signature, { mode: 0o600 });
            await writeFile(path.join(temporary, "release.json"), bytes, { mode: 0o600 });
            await this.publish(temporary, destination, release.manifestSha256);
        } finally {
            await rm(temporary, { recursive: true, force: true });
        }
        return release;
    }

    private async publish(temporary: string, destination: string, expectedHash: string) {
        try {
            await rename(temporary, destination);
        } catch (error) {
            if (!(error instanceof Error && "code" in error && ["EEXIST", "ENOTEMPTY"].includes(String(error.code))))
                throw error;
            const existing = parseRelease(await readFile(path.join(destination, "release.json")));
            if (existing.manifestSha256 !== expectedHash) throw new Error("Platform release version is immutable.");
        }
    }

    private async copyArtifacts(source: string, destination: string, release: ReturnType<typeof parseRelease>) {
        for (const [filename, artifact] of Object.entries(release.artifacts)) {
            const bytes = await readFile(path.join(source, "artifacts", filename));
            verifyArtifact(bytes, artifact);
            await writeFile(path.join(destination, "artifacts", filename), bytes, { mode: 0o600 });
        }
    }

    /** Each verified. */
    private async copyBundle(source: string, destination: string, release: ReturnType<typeof parseRelease>) {
        if (!release.bundle) return;
        const bundle = await readFile(path.join(source, BUNDLE_DIRECTORY, BUNDLE_FILE));
        if (digestOf(bundle) !== release.bundle.sha256)
            throw new Error("Server bundle does not match its platform release.");
        await mkdir(path.join(destination, BUNDLE_DIRECTORY), { recursive: true, mode: 0o700 });
        await writeFile(path.join(destination, BUNDLE_DIRECTORY, BUNDLE_FILE), bundle, { mode: 0o600 });
        for (const { file, pin } of runtimeBinaries(bundle)) {
            const bytes = await readFile(path.join(source, "artifacts", file));
            verifyPinned(bytes, pin);
            await writeFile(path.join(destination, BUNDLE_DIRECTORY, file), bytes, { mode: 0o600 });
        }
    }
}

export default new PlatformArtifactService();

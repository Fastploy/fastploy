import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => ({ root: "" }));
vi.mock("../utils/path.utils", () => ({
    PathUtils: {
        get internalDataRoot() {
            return mocks.root;
        },
    },
}));

import service from "./platform-artifact.service";

let directory: string;
let source: string;
const version = "1.2.3";
const sourceSha = "a".repeat(40);
const bytes = Buffer.from("verified binary fixture");
const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
function manifest() {
    const artifacts = Object.fromEntries(
        ["amd64", "arm64"].map((architecture) => [
            `fastploy-agent-linux-${architecture}`,
            {
                component: "compute",
                architecture,
                version: "0.2.0",
                sourceSha,
                sha256: createHash("sha256").update(bytes).digest("hex"),
                size: bytes.length,
            },
        ]),
    );
    return { version, sourceSha, artifacts };
}
async function fixture(value = manifest()) {
    await writeFile(path.join(source, "release.json"), JSON.stringify(value));
    for (const filename of Object.keys(value.artifacts))
        await writeFile(path.join(source, "artifacts", filename), bytes);
}
beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "fp-artifacts-"));
    mocks.root = path.join(directory, "storage");
    source = path.join(directory, "release");
    await mkdir(path.join(source, "artifacts"), { recursive: true });
    vi.stubEnv("FP_RELEASE_MANIFEST_FILE", path.join(source, "release.json"));
    await fixture();
});
afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
});
it("registers immutable copies and reads pinned artifacts after the mounted release disappears", async () => {
    const registered = await service.registerCurrentRelease();
    expect(registered.version).toBe(version);
    expect(registered.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await service.registerCurrentRelease()).toEqual(registered);
    await rm(source, { recursive: true });
    expect((await service.readArtifact(version, "compute", "arm64")).bytes).toEqual(bytes);
    expect((await service.readArtifact(version, "compute", "amd64")).artifact.version).toBe("0.2.0");
    await expect(service.readArtifact(version, "compute", "mips")).rejects.toThrow("architecture");
});
it("keeps the release signature with the registered release and serves the exact manifest bytes it signs", async () => {
    await writeFile(path.join(source, "release.json.sig"), "c2lnbmF0dXJl\n");
    await service.registerCurrentRelease();
    await rm(source, { recursive: true });
    expect(await service.readSignedRelease(version)).toEqual({
        release: (await readFile(path.join(mocks.root, "platform-releases", version, "release.json"))).toString(
            "base64",
        ),
        releaseSignature: "c2lnbmF0dXJl",
    });
});
it("registers a release built without the signing key with no signature, which Agents then refuse", async () => {
    await service.registerCurrentRelease();
    expect((await service.readSignedRelease(version)).releaseSignature).toBeUndefined();
    await expect(service.readSignedRelease("9.9.9")).rejects.toThrow("ENOENT");
});
it("targets each binary's own version, independent of the platform version", async () => {
    expect((await service.registerCurrentRelease()).versions).toEqual({ compute: "0.2.0" });
});
it("rejects replacing a registered release version", async () => {
    await service.registerCurrentRelease();
    await writeFile(path.join(source, "release.json"), JSON.stringify(manifest(), null, 2));
    await expect(service.registerCurrentRelease()).rejects.toThrow("immutable");
});
it.each(["size", "sha256"])("rejects mismatched artifact %s before registering", async (field) => {
    const release = manifest();
    if (field === "size") release.artifacts["fastploy-agent-linux-amd64"].size++;
    else release.artifacts["fastploy-agent-linux-amd64"].sha256 = "d".repeat(64);
    await fixture(release);
    await expect(service.registerCurrentRelease()).rejects.toThrow("artifact bytes");
    await expect(service.readRelease(version)).rejects.toThrow();
});
it("rejects invalid artifact identities and incomplete inventories", async () => {
    const release = manifest();
    delete release.artifacts["fastploy-agent-linux-amd64"];
    await fixture(release);
    await expect(service.registerCurrentRelease()).rejects.toThrow("both Agent binaries");
    const invalid = manifest();
    invalid.artifacts["fastploy-agent-linux-amd64"].sourceSha = "b".repeat(40);
    await fixture(invalid);
    await expect(service.registerCurrentRelease()).rejects.toThrow("identity");
});
it("requires stable Agent versions shared by both architectures", async () => {
    const release = manifest();
    release.artifacts["fastploy-agent-linux-amd64"].version = "0.2.0-rc.1";
    await fixture(release);
    await expect(service.registerCurrentRelease()).rejects.toThrow("stable semantic version");
    release.artifacts["fastploy-agent-linux-amd64"].version = "0.3.0";
    await fixture(release);
    await expect(service.registerCurrentRelease()).rejects.toThrow("share one version");
});
it("rejects corrupted retained bytes and manifest version drift", async () => {
    await service.registerCurrentRelease();
    const retained = path.join(mocks.root, "platform-releases", version);
    await writeFile(path.join(retained, "artifacts", "fastploy-agent-linux-amd64"), "corrupt");
    await expect(service.readArtifact(version, "compute", "amd64")).rejects.toThrow("artifact bytes");
    const release = JSON.parse(await readFile(path.join(retained, "release.json"), "utf8"));
    release.version = "1.2.4";
    await writeFile(path.join(retained, "release.json"), JSON.stringify(release));
    await expect(service.readRelease(version)).rejects.toThrow("identity differs");
});
it("requires a verified mounted release and rejects traversal versions", async () => {
    vi.stubEnv("FP_RELEASE_MANIFEST_FILE", "");
    await expect(service.registerCurrentRelease()).rejects.toThrow("no verified");
    await expect(service.readRelease("../escape")).rejects.toThrow();
});

it("concurrent registration converges on one immutable release", async () => {
    const [first, second] = await Promise.all([service.registerCurrentRelease(), service.registerCurrentRelease()]);
    expect(second).toEqual(first);
    expect((await service.readCurrentRelease()).manifestSha256).toBe(first.manifestSha256);
});

it("deletes stored releases nothing needs, keeping the running one and those in use", async () => {
    await service.registerCurrentRelease();
    const stored = path.join(mocks.root, "platform-releases");
    for (const name of ["1.0.0", "1.1.0", "1.2.0", "1.2.3-rc.1", "1.2.3.tmp"]) await mkdir(path.join(stored, name));
    await expect(service.pruneReleases(["1.1.0"])).resolves.toEqual(["1.0.0", "1.2.0"]);
    expect((await readdir(stored)).sort()).toEqual(["1.1.0", "1.2.3", "1.2.3-rc.1", "1.2.3.tmp"]);
    expect((await service.readArtifact(version, "compute", "arm64")).bytes).toEqual(bytes);
});
it("keeps every stored release without a mounted one to compare with", async () => {
    await service.registerCurrentRelease();
    vi.stubEnv("FP_RELEASE_MANIFEST_FILE", "");
    await mkdir(path.join(mocks.root, "platform-releases", "1.0.0"));
    await expect(service.pruneReleases([])).resolves.toEqual([]);
    expect(await readdir(path.join(mocks.root, "platform-releases"))).toContain("1.0.0");
});

describe("the Server bundle", () => {
    const bundle = Buffer.from(JSON.stringify({ version: "0.2.0", runtime: { runc: { version: "v1.6.0" } } }));
    async function withBundle(changes: { bundle?: Buffer } = {}) {
        await mkdir(path.join(source, "bundle"), { recursive: true });
        await writeFile(path.join(source, "bundle", "bundle.json"), changes.bundle ?? bundle);
        const pinned = changes.bundle && changes.bundle.toString() !== "{}" ? changes.bundle : bundle;
        await fixture({ ...manifest(), bundle: { version: "0.2.0", sha256: digest(pinned) } } as ReturnType<
            typeof manifest
        >);
    }

    it("is registered with the release and served file by file, verified against its pins", async () => {
        await withBundle();
        await writeFile(path.join(source, "release.json.sig"), "c2lnbmF0dXJl\n");
        await service.registerCurrentRelease();
        await rm(source, { recursive: true });
        const read = (file: string) => service.readReleaseFile(version, file);
        expect(await read("bundle.json")).toEqual(bundle);
        expect(await read("fastploy-agent-linux-arm64")).toEqual(bytes);
        expect((await read("release.json.sig"))?.toString()).toBe("c2lnbmF0dXJl\n");
        expect(JSON.parse((await read("release.json"))?.toString() ?? "").bundle.version).toBe("0.2.0");
        for (const file of ["addons/other.yaml", "bundle/../bundle.json", "fastploy-agent-linux-mips", "x"]) {
            expect(await read(file)).toBeUndefined();
        }
        expect(await service.readReleaseFile("9.9.9", "bundle.json")).toBeUndefined();
        expect(await service.readReleaseFile("../1.2.3", "release.json")).toBeUndefined();

        const retained = path.join(mocks.root, "platform-releases", version, "bundle");
        await writeFile(path.join(retained, "bundle.json"), "{}");
        await expect(read("bundle.json")).rejects.toThrow("does not match its release");
    });

    it("is not found, rather than failing, when the registered copy lacks a file", async () => {
        await withBundle();
        await service.registerCurrentRelease();
        const retained = path.join(mocks.root, "platform-releases", version);
        await rm(path.join(retained, "bundle", "bundle.json"));
        await rm(path.join(retained, "artifacts", "fastploy-agent-linux-amd64"));
        expect(await service.readReleaseFile(version, "bundle.json")).toBeUndefined();
        expect(await service.readReleaseFile(version, "fastploy-agent-linux-amd64")).toBeUndefined();
        expect(await service.readReleaseFile(version, "fastploy-agent-linux-arm64")).toEqual(bytes);
    });

    it("keeps and serves the runtime binaries the bundle pins, verified against their pins", async () => {
        const proxy = Buffer.from("fastploy-proxy amd64");
        const pinned = Buffer.from(
            JSON.stringify({
                version: "0.2.0",
                runtime: {
                    runc: { version: "v1.6.0", binaries: {} },
                    "fastploy-proxy": {
                        version: "0.2.0",
                        binaries: { amd64: { sha256: digest(proxy), size: proxy.length } },
                    },
                },
            }),
        );
        await writeFile(path.join(source, "artifacts", "fastploy-proxy-linux-amd64"), proxy);
        await withBundle({ bundle: pinned });
        await service.registerCurrentRelease();
        await rm(source, { recursive: true });

        expect(await service.readReleaseFile(version, "fastploy-proxy-linux-amd64")).toEqual(proxy);
        // An architecture or a component the bundle pins no binary for is not served.
        expect(await service.readReleaseFile(version, "fastploy-proxy-linux-arm64")).toBeUndefined();
        expect(await service.readReleaseFile(version, "runc-linux-amd64")).toBeUndefined();

        const retained = path.join(mocks.root, "platform-releases", version, "bundle", "fastploy-proxy-linux-amd64");
        await writeFile(retained, "tampered");
        await expect(service.readReleaseFile(version, "fastploy-proxy-linux-amd64")).rejects.toThrow(
            "does not match its pin",
        );
    });

    it("refuses to register a bundle whose runtime binary differs from its pin", async () => {
        const pinned = Buffer.from(
            JSON.stringify({
                version: "0.2.0",
                runtime: { "fastploy-proxy": { binaries: { amd64: { sha256: "0".repeat(64), size: 3 } } } },
            }),
        );
        await writeFile(path.join(source, "artifacts", "fastploy-proxy-linux-amd64"), "abc");
        await withBundle({ bundle: pinned });
        await expect(service.registerCurrentRelease()).rejects.toThrow("does not match its pin");
    });

    it("refuses to register a bundle the release does not pin", async () => {
        await withBundle({ bundle: Buffer.from("{}") });
        await expect(service.registerCurrentRelease()).rejects.toThrow("does not match its platform release");
    });

    it("is absent from a release registered before bundles", async () => {
        await service.registerCurrentRelease();
        expect(await service.readReleaseFile(version, "bundle.json")).toBeUndefined();
    });
});

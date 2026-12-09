import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
    createBundle,
    extractFiles,
    fetchRuntime,
    parseBundleBase,
    readBundleSource,
    shippedBinaries,
    writeBundle,
    writeRuntime,
} from "./server-bundle.mjs";

const repository = path.resolve(import.meta.dirname, "..");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const directories = [];
afterEach(() => Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true }))));

const files = (name) => ({ amd64: Buffer.from(`${name} amd64`), arm64: Buffer.from(`${name} arm64!`) });

/** A .tar.gz holding each of `contents` (path to bytes), made by the system's tar as upstream's archives are. */
async function archive(contents) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-archive-test-"));
    directories.push(directory);
    for (const [name, bytes] of Object.entries(contents)) {
        await fs.mkdir(path.join(directory, "tree", path.dirname(name)), { recursive: true });
        await fs.writeFile(path.join(directory, "tree", name), bytes);
    }
    execFileSync("tar", ["-czf", path.join(directory, "a.tar.gz"), "-C", path.join(directory, "tree"), "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    return fs.readFile(path.join(directory, "a.tar.gz"));
}

/** The upstream downloads, by address: containerd's archive with its shim and ctr, and runc's program. */
async function upstream() {
    const downloads = {};
    for (const architecture of ["amd64", "arm64"]) {
        downloads[`https://example.test/containerd/v2.4.3/containerd-linux-${architecture}.tar.gz`] = await archive({
            "bin/containerd": files("containerd")[architecture],
            "bin/containerd-shim-runc-v2": files("containerd-shim-runc-v2")[architecture],
            "bin/ctr": Buffer.from("ctr"),
        });
        downloads[`https://example.test/runc/v1.6.0/runc.${architecture}`] = files("runc")[architecture];
    }
    return downloads;
}
const sumsOf = (downloads, match) =>
    Object.fromEntries(
        ["amd64", "arm64"].map((architecture) => [
            architecture,
            sha256(Object.entries(downloads).find(([url]) => url.includes(match) && url.includes(architecture))[1]),
        ]),
    );
const downloads = await upstream();

const base = () => ({
    schema: 1,
    runtime: {
        containerd: {
            version: "v2.4.3",
            download: "https://example.test/containerd/v2.4.3/containerd-linux-{architecture}.tar.gz",
            sha256: sumsOf(downloads, "containerd-linux"),
        },
        "containerd-shim-runc-v2": { version: "v2.4.3" },
        runc: {
            version: "v1.6.0",
            download: "https://example.test/runc/v1.6.0/runc.{architecture}",
            sha256: sumsOf(downloads, "runc."),
        },
        "fastploy-proxy": { shipped: false },
        "fastploy-init": {},
    },
});
const fetchFile = async (url) => {
    if (!downloads[url]) throw new Error(`Download failed with HTTP 404: ${url}`);
    return downloads[url];
};
const binaries = Object.fromEntries(
    ["fastploy-agent", "containerd", "containerd-shim-runc-v2", "runc", "fastploy-init"].map((name) => [
        name,
        files(name),
    ]),
);
const pins = (name) => ({
    amd64: { sha256: sha256(binaries[name].amd64), size: binaries[name].amd64.length },
    arm64: { sha256: sha256(binaries[name].arm64), size: binaries[name].arm64.length },
});
const issuedAt = new Date("2026-12-01T10:00:00.750Z");

describe("the Server bundle's source", () => {
    it("is valid in this repository and pins the runtime", async () => {
        const source = await readBundleSource(repository);
        expect(Object.keys(source.runtime).sort()).toEqual([
            "containerd",
            "containerd-shim-runc-v2",
            "fastploy-init",
            "fastploy-proxy",
            "runc",
        ]);
        expect(source.runtime.containerd.version).toMatch(/^v2\.\d+\.\d+$/);
    });

    it.each([
        ["another schema", (b) => (b.schema = 2), "schema 1"],
        ["another field", (b) => (b.images = {}), "not images"],
        ["a missing component", (b) => delete b.runtime.runc, "runtime lists exactly"],
        ["another component", (b) => (b.runtime.crun = { version: "1.0.0" }), "runtime lists exactly"],
        ["containerd by branch", (b) => (b.runtime.containerd.version = "main"), "upstream release tag"],
        ["runc without a version", (b) => delete b.runtime.runc.version, "upstream release tag"],
        ["a version of its own for the proxy", (b) => (b.runtime["fastploy-proxy"].version = "1.0.0"), "bundle's"],
        ["a shim of another containerd", (b) => (b.runtime["containerd-shim-runc-v2"].version = "v2.4.2"), "takes"],
        ["shipped as true", (b) => (b.runtime["fastploy-init"].shipped = true), "shipped is false"],
        ["runc not shipped", (b) => (b.runtime.runc.shipped = false), "holds only"],
        ["a download of its own for the shim", (b) => (b.runtime["containerd-shim-runc-v2"].download = "x"), "only"],
        ["a download that is no address", (b) => (b.runtime.runc.download = "runc/v1.6.0/{architecture}"), "address"],
        [
            "a download of another release",
            (b) => (b.runtime.runc.download = "https://e.test/v1.5.0/runc.{architecture}"),
            "address",
        ],
        [
            "a download for one architecture",
            (b) => (b.runtime.runc.download = "https://e.test/v1.6.0/runc.amd64"),
            "address",
        ],
        ["a download without its SHA-256", (b) => delete b.runtime.containerd.sha256, "sha256 pins"],
        ["a SHA-256 for amd64 only", (b) => delete b.runtime.runc.sha256.arm64, "sha256 pins"],
        ["a SHA-256 that is not one", (b) => (b.runtime.runc.sha256.arm64 = "abc"), "sha256 pins"],
    ])("refuses %s", (_label, change, message) => {
        const value = base();
        change(value);
        expect(() => parseBundleBase(value)).toThrow(message);
    });

    it("names the binaries a release builds: the Agent's and every shipped component's", () => {
        expect(shippedBinaries(base())).toEqual([
            "fastploy-agent",
            "containerd",
            "containerd-shim-runc-v2",
            "runc",
            "fastploy-init",
        ]);
    });
});

describe("bundle.json", () => {
    it("takes the Agent's version, pins every shipped binary, and expires 180 days after its issue", () => {
        expect(createBundle({ base: base(), version: "0.63.0", issuedAt, binaries })).toEqual({
            schema: 1,
            version: "0.63.0",
            issuedAt: "2026-12-01T10:00:00Z",
            expiresAt: "2027-05-30T10:00:00Z",
            agent: { version: "0.63.0", binaries: pins("fastploy-agent") },
            runtime: {
                containerd: { version: "v2.4.3", binaries: pins("containerd") },
                "containerd-shim-runc-v2": { version: "v2.4.3", binaries: pins("containerd-shim-runc-v2") },
                runc: { version: "v1.6.0", binaries: pins("runc") },
                "fastploy-proxy": { version: "0.63.0", binaries: {} },
                "fastploy-init": { version: "0.63.0", binaries: pins("fastploy-init") },
            },
        });
    });

    it("pins another checksum for a binary that differs by one byte", () => {
        const changed = { ...binaries, containerd: { ...binaries.containerd, amd64: Buffer.from("containerd amd65") } };
        const [before, after] = [binaries, changed].map(
            (files) => createBundle({ base: base(), version: "0.63.0", issuedAt, binaries: files }).runtime.containerd,
        );
        expect(after.binaries.amd64.sha256).not.toBe(before.binaries.amd64.sha256);
    });

    it("needs a stable version and both binaries of everything shipped", () => {
        expect(() => createBundle({ base: base(), version: "dev", issuedAt, binaries })).toThrow(
            "stable semantic version",
        );
        const noArm = { ...binaries, "fastploy-init": { amd64: binaries["fastploy-init"].amd64 } };
        expect(() => createBundle({ base: base(), version: "0.63.0", issuedAt, binaries: noArm })).toThrow(
            "fastploy-init for arm64",
        );
    });

    it("is written into a release from this repository's source and the release's binaries", async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-bundle-test-"));
        directories.push(directory);
        await fs.mkdir(path.join(directory, "artifacts"));
        for (const name of [
            "fastploy-agent",
            "containerd",
            "containerd-shim-runc-v2",
            "runc",
            "fastploy-proxy",
            "fastploy-init",
        ]) {
            for (const [architecture, bytes] of Object.entries(binaries[name] ?? files(name))) {
                await fs.writeFile(path.join(directory, "artifacts", `${name}-linux-${architecture}`), bytes);
            }
        }
        const written = await writeBundle(repository, directory, { version: "0.63.0", issuedAt });
        expect(written.version).toBe("0.63.0");
        expect(await fs.readFile(path.join(directory, "bundle", "bundle.json"))).toEqual(written.bytes);
        const bundle = JSON.parse(written.bytes.toString());
        expect(bundle.agent.binaries).toEqual(pins("fastploy-agent"));
        expect(bundle.runtime.runc).toEqual({ version: expect.stringMatching(/^v1\./), binaries: pins("runc") });
        // fastploy-proxy ships with every release, under the bundle's version.
        const proxy = files("fastploy-proxy");
        expect(bundle.runtime["fastploy-proxy"]).toEqual({
            version: "0.63.0",
            binaries: {
                amd64: { sha256: sha256(proxy.amd64), size: proxy.amd64.length },
                arm64: { sha256: sha256(proxy.arm64), size: proxy.arm64.length },
            },
        });
        expect(bundle.runtime["fastploy-init"]).toEqual({ version: "0.63.0", binaries: pins("fastploy-init") });
    });
});

describe("the runtime's upstream programs", () => {
    it("are downloaded from the pinned addresses, checked, and taken out of containerd's archive", async () => {
        const programs = await fetchRuntime(base(), ["amd64", "arm64"], fetchFile);
        expect(Object.keys(programs).sort()).toEqual(["containerd", "containerd-shim-runc-v2", "runc"]);
        for (const name of Object.keys(programs)) expect(programs[name]).toEqual(files(name));
    });

    it("refuse a download whose SHA-256 is not the pinned one", async () => {
        const tampered = async (url) => (url.includes("runc.arm64") ? Buffer.from("runc arm64?") : fetchFile(url));
        await expect(fetchRuntime(base(), ["amd64", "arm64"], tampered)).rejects.toThrow(
            "https://example.test/runc/v1.6.0/runc.arm64 does not match the SHA-256",
        );
    });

    it("refuse containerd's archive without the shim", async () => {
        const archived = await archive({ "bin/containerd": Buffer.from("containerd") });
        const value = base();
        value.runtime.containerd.sha256.amd64 = sha256(archived);
        const without = async (url) => (url.endsWith("linux-amd64.tar.gz") ? archived : fetchFile(url));
        await expect(fetchRuntime(value, ["amd64"], without)).rejects.toThrow("holds no bin/containerd-shim-runc-v2");
    });

    it("take only regular files from an archive, and long paths in every format tar writes", async () => {
        const archived = await archive({
            "bin/containerd": Buffer.from("x".repeat(1500)),
            "bin/ctr": Buffer.from("y"),
        });
        expect(extractFiles(archived, ["bin/containerd", "bin"])).toEqual({
            "bin/containerd": Buffer.from("x".repeat(1500)),
        });
        const long = `${"d".repeat(120)}/containerd`;
        expect(extractFiles(await archive({ [long]: Buffer.from("z") }), [long])).toEqual({ [long]: Buffer.from("z") });
        // GNU's long name entry and a pax header, as GNU tar and bsdtar write a path over 100 bytes.
        const header = (name, size, type) => {
            const block = Buffer.alloc(512);
            block.write(name, 0);
            block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
            block.write(type, 156);
            return block;
        };
        const padded = (bytes) => Buffer.concat([bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
        // A pax record counts its own length: 3 digits, a space, "path=", the path and a newline.
        const record = `${3 + 1 + 5 + long.length + 1} path=${long}\n`;
        for (const [type, data] of [
            ["L", Buffer.from(`${long}\0`)],
            ["x", Buffer.from(record)],
        ]) {
            const tar = Buffer.concat([
                header("././@LongLink", data.length, type),
                padded(data),
                header("short", 1, "0"),
                padded(Buffer.from("z")),
                Buffer.alloc(1024),
            ]);
            expect(extractFiles(gzipSync(tar), [long])).toEqual({ [long]: Buffer.from("z") });
        }
    });

    it("are written into a release beside the Agent's binaries, from this repository's pins", async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-runtime-test-"));
        directories.push(directory);
        const source = JSON.parse(await fs.readFile(path.join(repository, "setup/server-bundle/bundle.base.json")));
        const served = {};
        for (const architecture of ["amd64", "arm64"]) {
            const url = (name) => source.runtime[name].download.replaceAll("{architecture}", architecture);
            served[url("containerd")] =
                downloads[`https://example.test/containerd/v2.4.3/containerd-linux-${architecture}.tar.gz`];
            served[url("runc")] = downloads[`https://example.test/runc/v1.6.0/runc.${architecture}`];
        }
        // The archives stand in for upstream's, so the repository's pins refuse them.
        await expect(writeRuntime(repository, directory, async (url) => served[url])).rejects.toThrow(
            "does not match the SHA-256",
        );
        expect(Object.keys(served).every((url) => url.startsWith("https://github.com/"))).toBe(true);
    });
});

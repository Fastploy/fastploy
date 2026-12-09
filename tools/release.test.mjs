import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { RELEASE_ARTIFACTS } from "./release-manifest.mjs";

const directories = [];
const servers = [];
/**
 * Points the fixture's Server bundle at a server in this process that stands in for upstream's downloads: containerd's
 * archive and runc for each architecture, pinned by their SHA-256.
 */
async function serveRuntime(root) {
    const files = {};
    for (const architecture of ["amd64", "arm64"]) {
        const tree = path.join(root, `runtime-${architecture}`);
        await fs.mkdir(path.join(tree, "bin"), { recursive: true });
        for (const name of ["containerd", "containerd-shim-runc-v2"])
            await fs.writeFile(path.join(tree, "bin", name), `${name} ${architecture}`);
        execFileSync("tar", ["-czf", `${tree}.tar.gz`, "-C", tree, "bin"], {
            env: { ...process.env, COPYFILE_DISABLE: "1" },
        });
        files[`/containerd/v2.4.3/containerd-linux-${architecture}.tar.gz`] = await fs.readFile(`${tree}.tar.gz`);
        files[`/runc/v1.6.0/runc.${architecture}`] = Buffer.from(`runc ${architecture}`);
    }
    const server = createServer((request, response) => {
        response.statusCode = files[request.url] ? 200 : 404;
        response.end(files[request.url] ?? "not found");
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${server.address().port}`;
    const sums = (prefix) =>
        Object.fromEntries(
            ["amd64", "arm64"].map((architecture) => [
                architecture,
                createHash("sha256")
                    .update(
                        Object.entries(files).find(([url]) => url.startsWith(prefix) && url.includes(architecture))[1],
                    )
                    .digest("hex"),
            ]),
        );
    const file = path.join(root, "setup/server-bundle/bundle.base.json");
    const base = JSON.parse(await fs.readFile(file, "utf8"));
    base.runtime.containerd = {
        version: "v2.4.3",
        download: `${address}/containerd/v2.4.3/containerd-linux-{architecture}.tar.gz`,
        sha256: sums("/containerd/"),
    };
    base.runtime["containerd-shim-runc-v2"] = { version: "v2.4.3" };
    base.runtime.runc = {
        version: "v1.6.0",
        download: `${address}/runc/v1.6.0/runc.{architecture}`,
        sha256: sums("/runc/"),
    };
    await fs.writeFile(file, JSON.stringify(base));
}
async function fixture() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-release-test-"));
    directories.push(root);
    await fs.mkdir(path.join(root, "tools"));
    for (const name of [
        "release.mjs",
        "release-manifest.mjs",
        "release-signing.mjs",
        "agent-version.mjs",
        "server-bundle.mjs",
    ]) {
        await fs.copyFile(new URL(name, import.meta.url), path.join(root, "tools", name));
    }
    await fs.mkdir(path.join(root, "integrations/deploy-action"), { recursive: true });
    await fs.copyFile(
        new URL("../integrations/deploy-action/release-signature.mjs", import.meta.url),
        path.join(root, "integrations/deploy-action/release-signature.mjs"),
    );
    await fs.writeFile(path.join(root, "package.json"), '{"version":"0.1.0"}');
    await fs.mkdir(path.join(root, "agent"));
    await fs.writeFile(
        path.join(root, "agent/version.json"),
        JSON.stringify({ version: "0.2.0", inputsSha256: "a".repeat(64) }),
    );
    await fs.writeFile(path.join(root, "agent/main.go"), "package main\n");
    await fs.mkdir(path.join(root, "setup/server-bundle"), { recursive: true });
    await fs.cp(new URL("../setup/server-bundle/", import.meta.url), path.join(root, "setup/server-bundle"), {
        recursive: true,
    });
    return root;
}
const run = (root, command, env = {}) =>
    execFileSync(process.execPath, [path.join(root, "tools/release.mjs"), ...command.split(" ")], {
        cwd: root,
        env: { ...process.env, ...env },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
const runAsync = (root, command, env) =>
    promisify(execFile)(process.execPath, [path.join(root, "tools/release.mjs"), ...command.split(" ")], {
        cwd: root,
        env: { ...process.env, ...env },
        encoding: "utf8",
    });
afterEach(async () => {
    for (const server of servers.splice(0)) server.close();
    await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("release version files", () => {
    it("passes a stable version in package.json and fails any other", async () => {
        const root = await fixture();
        expect(run(root, "versions")).toContain("0.1.0");
        await fs.writeFile(path.join(root, "package.json"), '{"version":"0.2.0-rc.1"}');
        expect(() => run(root, "versions")).toThrow("must be a stable semantic version");
    });
});

describe("release manifest in the image", () => {
    it("describes the binaries, ships the runtime's programs, pins the Server bundle and signs the release", async () => {
        const root = await fixture();
        await serveRuntime(root);
        const release = path.join(root, "release");
        const binaries = path.join(release, "artifacts");
        await fs.mkdir(binaries, { recursive: true });
        // The Server bundle's own binaries, fastploy-proxy's and fastploy-init's, sit beside the Agents the release describes.
        for (const name of [
            ...Object.keys(RELEASE_ARTIFACTS),
            "fastploy-proxy-linux-amd64",
            "fastploy-proxy-linux-arm64",
            "fastploy-init-linux-amd64",
            "fastploy-init-linux-arm64",
        ])
            await fs.writeFile(path.join(binaries, name), Buffer.from(`binary ${name}`));
        const env = { RELEASE_SOURCE_SHA: "b".repeat(40) };
        await runAsync(root, "manifest release", env);
        const manifest = JSON.parse(await fs.readFile(path.join(release, "release.json"), "utf8"));
        expect(manifest).toMatchObject({ version: "0.1.0", sourceSha: "b".repeat(40) });
        expect(manifest.artifacts["fastploy-agent-linux-amd64"]).toMatchObject({
            version: "0.2.0",
            sourceSha: "b".repeat(40),
            sha256: createHash("sha256").update("binary fastploy-agent-linux-amd64").digest("hex"),
        });
        expect(Object.keys(manifest.artifacts).sort()).toEqual(Object.keys(RELEASE_ARTIFACTS).sort());
        // The Server bundle takes the Agent's version, and release.json pins its exact bytes.
        const bundleBytes = await fs.readFile(path.join(release, "bundle/bundle.json"));
        expect(manifest.bundle).toEqual({
            version: "0.2.0",
            sha256: createHash("sha256").update(bundleBytes).digest("hex"),
        });
        const bundle = JSON.parse(bundleBytes.toString());
        expect(bundle.agent.binaries.arm64.sha256).toBe(
            createHash("sha256").update("binary fastploy-agent-linux-arm64").digest("hex"),
        );
        // The runtime's upstream programs are downloaded, checked, and pinned beside the Agent's binaries.
        expect(await fs.readFile(path.join(binaries, "containerd-shim-runc-v2-linux-arm64"), "utf8")).toBe(
            "containerd-shim-runc-v2 arm64",
        );
        expect(bundle.runtime.runc).toEqual({
            version: "v1.6.0",
            binaries: {
                amd64: { sha256: createHash("sha256").update("runc amd64").digest("hex"), size: 10 },
                arm64: { sha256: createHash("sha256").update("runc arm64").digest("hex"), size: 10 },
            },
        });
        expect(bundle.runtime["fastploy-proxy"].binaries.amd64.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(bundle.runtime["fastploy-init"].binaries.amd64.sha256).toBe(
            createHash("sha256").update("binary fastploy-init-linux-amd64").digest("hex"),
        );

        // Without the signing key, as in development and pull requests, the release is unsigned.
        await expect(fs.access(path.join(release, "release.json.sig"))).rejects.toThrow();
        const { privateKey, publicKey } = generateKeyPairSync("ed25519");
        const keyFile = path.join(root, "signing-key.pem");
        await fs.writeFile(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }));
        const trusted = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
        await fs.mkdir(path.join(root, "agent/internal/release"), { recursive: true });
        await fs.writeFile(path.join(root, "agent/internal/release/release.go"), `"${trusted}",\n`);
        await runAsync(root, "manifest release", { ...env, RELEASE_SIGNING_KEY_FILE: keyFile });
        const signature = Buffer.from(await fs.readFile(path.join(release, "release.json.sig"), "utf8"), "base64");
        expect(verify(null, await fs.readFile(path.join(release, "release.json")), publicKey, signature)).toBe(true);
    }, 30_000);

    it("leaves a development build, which has no source commit, without a release", async () => {
        const root = await fixture();
        expect(run(root, "manifest release", { RELEASE_SOURCE_SHA: "" })).toContain("carries no platform release");
        await expect(fs.access(path.join(root, "release"))).rejects.toThrow();
    });
});

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiedRelease } from "../integrations/deploy-action/install-cli.mjs";
import { signedByFastploy } from "../integrations/deploy-action/release-signature.mjs";
import { generateKeyPair, PUBLIC_KEY_FILES, publicKeysIn, signBytes, signReleaseFile } from "./release-signing.mjs";

const repository = path.resolve(import.meta.dirname, "..");
const directories = [];
const servers = [];
async function temporary() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-signing-test-"));
    directories.push(directory);
    return directory;
}
function keyPair() {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    return {
        pem: privateKey.export({ format: "pem", type: "pkcs8" }),
        privateKey,
        publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"),
    };
}
/** A repository whose Agent trusts `keys`, as the release build reads them. */
async function repositoryTrusting(keys) {
    const root = await temporary();
    const file = path.join(root, PUBLIC_KEY_FILES[0]);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `var releasePublicKeys = []string{\n${keys.map((key) => `\t"${key}",\n`).join("")}}\n`);
    return root;
}
afterEach(async () => {
    for (const server of servers.splice(0)) server.close();
    await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("release signatures", () => {
    it("verify with any trusted key and fail for another key or changed bytes", () => {
        const [current, next, other] = [keyPair(), keyPair(), keyPair()];
        const bytes = Buffer.from('{"version":"1.0.0"}\n');
        const signature = signBytes(bytes, current.pem);
        expect(signedByFastploy(bytes, `${signature}\n`, [next.publicKey, current.publicKey])).toBe(true);
        expect(signedByFastploy(bytes, signature, [other.publicKey])).toBe(false);
        expect(signedByFastploy(Buffer.from('{"version":"1.0.1"}\n'), signature, [current.publicKey])).toBe(false);
        expect(signedByFastploy(bytes, signature, [])).toBe(false);
    });

    it("sign a release file only with a key the Agent being built trusts", async () => {
        const [trusted, untrusted] = [keyPair(), keyPair()];
        const root = await repositoryTrusting([trusted.publicKey]);
        const file = path.join(root, "release.json");
        await fs.writeFile(file, '{"version":"1.0.0"}\n');
        const keyFile = path.join(root, "key.pem");

        expect(await signReleaseFile(file, { keyFile: undefined, repository: root })).toBe(false);
        await fs.writeFile(keyFile, "");
        expect(await signReleaseFile(file, { keyFile, repository: root })).toBe(false);
        await expect(fs.access(`${file}.sig`)).rejects.toThrow();

        await fs.writeFile(keyFile, untrusted.pem);
        await expect(signReleaseFile(file, { keyFile, repository: root })).rejects.toThrow(
            `RELEASE_SIGNING_KEY does not match a public key in ${PUBLIC_KEY_FILES[0]}`,
        );
        await fs.writeFile(keyFile, trusted.pem);
        expect(await signReleaseFile(file, { keyFile, repository: root })).toBe(true);
        const signature = await fs.readFile(`${file}.sig`, "utf8");
        expect(signedByFastploy(await fs.readFile(file), signature, [trusted.publicKey])).toBe(true);
    });

    it("generate a key pair whose private key only its owner can read and whose public key verifies", async () => {
        const file = path.join(await temporary(), "release-signing-key.pem");
        const publicKey = await generateKeyPair(file);
        expect(publicKeysIn(`"${publicKey}",`)).toEqual([publicKey]);
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
        const bytes = Buffer.from("release");
        expect(signedByFastploy(bytes, signBytes(bytes, await fs.readFile(file, "utf8")), [publicKey])).toBe(true);
        await expect(generateKeyPair(file)).rejects.toThrow("EEXIST");
    });

    it("are checked with the same keys by the Agent, and by the CLI and the deploy action", async () => {
        const [agent, ...others] = await Promise.all(
            PUBLIC_KEY_FILES.map(async (file) => publicKeysIn(await fs.readFile(path.join(repository, file), "utf8"))),
        );
        for (const keys of others) expect(keys).toEqual(agent);
    });
});

describe("deploy action CLI install", () => {
    /** Serves a CLI release as the control plane does, with `overrides` replacing files by path. */
    async function controlPlane(key, overrides = {}) {
        const tarball = Buffer.from("cli tarball");
        const sha256 = createHash("sha256").update(tarball).digest("hex");
        const manifest = Buffer.from(
            `${JSON.stringify({ version: "1.2.3", sha256, file: `fastploy-1.2.3-${sha256}.tgz` })}\n`,
        );
        const files = {
            "/cli/latest.json": manifest,
            "/cli/latest.json.sig": `${sign(null, manifest, key).toString("base64")}\n`,
            [`/cli/fastploy-1.2.3-${sha256}.tgz`]: tarball,
            ...overrides,
        };
        const server = createServer((request, response) => {
            const body = files[request.url];
            response.statusCode = body === undefined ? 404 : 200;
            response.end(body ?? "not found");
        });
        servers.push(server);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        return { origin: `http://127.0.0.1:${server.address().port}`, tarball, sha256 };
    }

    it("installs only a signed release whose tarball matches the signed checksum", async () => {
        const [fastploy, attacker] = [keyPair(), keyPair()];
        const keys = [fastploy.publicKey];
        const { origin, tarball } = await controlPlane(fastploy.privateKey);
        expect(await verifiedRelease(origin, keys)).toMatchObject({ release: { version: "1.2.3" }, tarball });

        const forged = await controlPlane(attacker.privateKey);
        await expect(verifiedRelease(forged.origin, keys)).rejects.toThrow("not signed with Fastploy's release key");
        const unsigned = await controlPlane(fastploy.privateKey, { "/cli/latest.json.sig": undefined });
        await expect(verifiedRelease(unsigned.origin, keys)).rejects.toThrow("not signed");
        const plain = await controlPlane(fastploy.privateKey);
        const swapped = await controlPlane(fastploy.privateKey, {
            [`/cli/fastploy-1.2.3-${plain.sha256}.tgz`]: Buffer.from("backdoored"),
        });
        await expect(verifiedRelease(swapped.origin, keys)).rejects.toThrow("does not match its signed checksum");
        expect(signedByFastploy(Buffer.from("x"), "", keys)).toBe(false);
    });

    it("downloads again after a server error, but not after a missing file", async () => {
        const fastploy = keyPair();
        const { origin, tarball } = await controlPlane(fastploy.privateKey);
        let failures = 2;
        const flaky = createServer((request, response) => {
            if (request.url === "/cli/latest.json" && failures-- > 0) {
                response.statusCode = 503;
                response.end("busy");
                return;
            }
            fetch(`${origin}${request.url}`).then(
                async (upstream) => {
                    response.statusCode = upstream.status;
                    response.end(Buffer.from(await upstream.arrayBuffer()));
                },
                () => {
                    response.statusCode = 502;
                    response.end();
                },
            );
        });
        servers.push(flaky);
        await new Promise((resolve) => flaky.listen(0, "127.0.0.1", resolve));
        const flakyOrigin = `http://127.0.0.1:${flaky.address().port}`;
        expect(await verifiedRelease(flakyOrigin, [fastploy.publicKey], { retryDelayMs: 1 })).toMatchObject({
            tarball,
        });
        expect(failures).toBe(-1);

        const missing = await controlPlane(fastploy.privateKey, { "/cli/latest.json": undefined });
        await expect(verifiedRelease(missing.origin, [fastploy.publicKey], { retryDelayMs: 1 })).rejects.toThrow(
            "answered 404",
        );
    });

    it("refuses a signed manifest that names another file", async () => {
        const fastploy = keyPair();
        const manifest = Buffer.from(JSON.stringify({ version: "1.2.3", sha256: "a".repeat(64), file: "../x.tgz" }));
        const { origin } = await controlPlane(fastploy.privateKey, {
            "/cli/latest.json": manifest,
            "/cli/latest.json.sig": sign(null, manifest, fastploy.privateKey).toString("base64"),
        });
        await expect(verifiedRelease(origin, [fastploy.publicKey])).rejects.toThrow("the release manifest is invalid");
    });
});

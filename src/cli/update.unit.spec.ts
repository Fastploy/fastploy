import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fakeApi, signedReleaseRoutes, testContext } from "./cli-test.fixture";
import { installRelease, latestRelease, newerVersion, parseRelease, signedLatestRelease, updateNotice } from "./update";

const tarball = Buffer.from("tarball");
const sha256 = createHash("sha256").update(tarball).digest("hex");
const release = { version: "0.6.0", sha256, file: `fastploy-0.6.0-${sha256}.tgz` };

describe("CLI updates", () => {
    afterEach(() => vi.unstubAllEnvs());
    it("accepts only a manifest whose file name carries its version and checksum", () => {
        expect(parseRelease(release)).toEqual(release);
        for (const invalid of [
            null,
            { ...release, version: "latest" },
            { ...release, sha256: "x" },
            { ...release, file: "../evil.tgz" },
        ])
            expect(() => parseRelease(invalid)).toThrow("The release description latest.json is invalid");
    });

    it("trusts a release manifest only with the release key's signature over its exact bytes", async () => {
        const signed = signedReleaseRoutes(release);
        expect(await signedLatestRelease(testContext({ fetch: fakeApi(signed).fetch }))).toEqual(release);

        const other = generateKeyPairSync("ed25519").privateKey;
        const tampered = { ...release, version: "0.6.1", file: `fastploy-0.6.1-${sha256}.tgz` };
        for (const routes of [
            { "GET /cli/latest.json": release },
            signedReleaseRoutes(release, other),
            { ...signedReleaseRoutes(release), "GET /cli/latest.json": tampered },
            { ...signedReleaseRoutes(release), "GET /cli/latest.json.sig": () => new Response("") },
        ])
            await expect(signedLatestRelease(testContext({ fetch: fakeApi(routes).fetch }))).rejects.toThrow(
                "This release is not signed with Fastploy's release key; nothing was installed.",
            );
    });

    it("compares versions, treating a development build as older than any release", () => {
        expect(newerVersion("0.6.0", "0.5.9")).toBe(true);
        expect(newerVersion("0.10.0", "0.9.0")).toBe(true);
        expect(newerVersion("0.5.0", "0.5.0")).toBe(false);
        expect(newerVersion("0.4.9", "0.5.0")).toBe(false);
        expect(newerVersion("0.1.0", "0.0.0-dev")).toBe(true);
    });

    it("installs a verified download with npm and refuses a tampered one", async () => {
        const exec = vi.fn(() => 0);
        const server = fakeApi({
            "GET /cli/latest.json": release,
            [`GET /cli/${release.file}`]: () => new Response(tarball),
        });
        const context = testContext({ fetch: server.fetch, exec });
        expect(await latestRelease(context)).toEqual(release);
        await installRelease(context, release);
        expect(exec).toHaveBeenCalledWith("npm", [
            "install",
            "--global",
            "--prefix",
            path.join(context.home, ".fastploy"),
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            expect.stringMatching(new RegExp(`${release.file}$`)),
        ]);

        const tampered = testContext({
            fetch: fakeApi({ [`GET /cli/${release.file}`]: () => new Response("other") }).fetch,
            exec,
        });
        await expect(installRelease(tampered, release)).rejects.toThrow("does not match its checksum");
        const failing = testContext({ fetch: server.fetch, exec: () => 1, platform: "win32" });
        await expect(installRelease(failing, release)).rejects.toThrow(
            `npm could not install the update into ${path.join(failing.home, ".fastploy")}.`,
        );
        const missing = testContext({ fetch: fakeApi({}).fetch });
        await expect(installRelease(missing, release)).rejects.toThrow("failed (404)");
    });

    it("mentions a newer release at most once a day, and never with --json or for a development build", async () => {
        const server = fakeApi({ "GET /cli/latest.json": release });
        const context = testContext({ fetch: server.fetch });
        expect(await updateNotice(context)).toBeUndefined();
        vi.stubEnv("FASTPLOY_CLI_VERSION", "0.5.0");
        vi.resetModules();
        const released = await import("./update");
        expect(await released.updateNotice(context)).toBe(
            "Fastploy CLI 0.6.0 is available (this is 0.5.0). Run fastploy update.",
        );
        await released.updateNotice(context);
        expect(server.calls).toHaveLength(1);
        expect(await released.updateNotice({ ...context, json: true })).toBeUndefined();
        expect(await released.updateNotice({ ...context, env: { CI: "true" } })).toBeUndefined();

        const offline = testContext({ fetch: fakeApi({}).fetch });
        expect(await released.updateNotice(offline)).toBeUndefined();
        await mkdir(offline.configDir, { recursive: true });
        await writeFile(
            path.join(offline.configDir, "update-check.json"),
            JSON.stringify({ checkedAt: offline.now(), latest: "0.0.0" }),
        );
        expect(await released.updateNotice(offline)).toBeUndefined();
        // A copy in a Node version's global folder says how to move to the CLI's own directory.
        expect(await released.updateNotice({ ...offline, cliDir: path.join(offline.home, "node", "lib") })).toBe(
            `This Fastploy CLI is in a global folder of one Node.js version, so each Node.js version keeps its own copy. Run fastploy update to move it to ${path.join(offline.home, ".fastploy")}.`,
        );
    });
});

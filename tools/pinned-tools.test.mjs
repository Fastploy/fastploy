import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { baseDocument, installTool, PINS, toolDirectory } from "./pinned-tools.mjs";

function temporary(context) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fp-pinned-tools-"));
    context.onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

const noWait = async () => {};

describe("pinned tools", () => {
    it("pins every tool for the CI runners' and the laptops' platforms", () => {
        for (const [name, { assets, version }] of Object.entries(PINS)) {
            expect(Object.keys(assets).sort(), name).toEqual([
                "darwin-arm64",
                "darwin-x64",
                "linux-arm64",
                "linux-x64",
            ]);
            for (const [asset, sha256] of Object.values(assets)) {
                expect(asset).toContain(version);
                expect(sha256).toMatch(/^[0-9a-f]{64}$/);
            }
        }
    });

    it("keeps a download only when its SHA-256 matches the pin", async (context) => {
        const env = { RUNNER_TOOL_CACHE: temporary(context) };
        const options = { env, platform: "linux", arch: "x64", sleep: noWait };
        const wrong = async () => new Response("not the archive");
        await expect(installTool("oasdiff", { ...options, fetchImpl: wrong })).rejects.toThrow(
            /not the pinned 71a85930/,
        );
        expect(fs.readdirSync(env.RUNNER_TOOL_CACHE)).toEqual([]);
        await expect(installTool("oasdiff", { ...options, platform: "win32" })).rejects.toThrow(
            "No pinned oasdiff build for win32-x64.",
        );
    });

    it("installs through a directory of its own, and checks the binary's SHA-256 again on every later use", async (context) => {
        const env = { RUNNER_TOOL_CACHE: temporary(context) };
        const archive = "the archive";
        const sha256 = createHash("sha256").update(archive).digest("hex");
        const pins = {
            tool: {
                version: "1.0.0",
                url: () => "https://example.invalid/tool",
                assets: { "linux-x64": ["tool.tgz", sha256] },
            },
        };
        let downloads = 0;
        const fetchImpl = async () => {
            downloads++;
            return new Response(archive);
        };
        const extract = (_archive, directory, name) => fs.writeFileSync(path.join(directory, name), "#!/bin/sh\n");
        const options = { env, platform: "linux", arch: "x64", pins, fetchImpl, extract, sleep: noWait };
        const binary = await installTool("tool", options);
        expect(binary).toBe(path.join(toolDirectory("tool", options), "tool"));
        expect(fs.readdirSync(env.RUNNER_TOOL_CACHE)).toEqual([path.basename(path.dirname(binary))]);
        expect(await installTool("tool", options)).toBe(binary);
        expect(downloads).toBe(1);
        // A binary changed after its check is replaced.
        fs.writeFileSync(binary, "#!/bin/sh\necho changed\n");
        await installTool("tool", options);
        expect(downloads).toBe(2);
        expect(fs.readFileSync(binary, "utf8")).toBe("#!/bin/sh\n");
    });

    it("retries a dropped download, waiting longer each time", async (context) => {
        const env = { RUNNER_TOOL_CACHE: temporary(context) };
        let attempts = 0;
        const waits = [];
        const fetchImpl = async () => {
            attempts++;
            if (attempts < 3) throw new TypeError("fetch failed");
            return new Response("still not the archive");
        };
        const sleep = async (ms) => {
            waits.push(ms);
        };
        const options = { env, platform: "darwin", arch: "arm64", fetchImpl, sleep };
        await expect(installTool("actionlint", options)).rejects.toThrow(/SHA-256/);
        expect(attempts).toBe(3);
        expect(waits).toEqual([5000, 10000]);
    });

    it("gives up on a release download that keeps failing, naming the HTTP status", async (context) => {
        const env = { RUNNER_TOOL_CACHE: temporary(context) };
        let attempts = 0;
        const fetchImpl = async () => {
            attempts++;
            return new Response("Not Found", { status: 404 });
        };
        const options = { env, platform: "linux", arch: "arm64", fetchImpl, sleep: noWait };
        const { version, url, assets } = PINS.actionlint;
        await expect(installTool("actionlint", options)).rejects.toThrow(
            `Downloading ${url(version, assets["linux-arm64"][0])} failed: HTTP 404.`,
        );
        expect(attempts).toBe(3);
        expect(fs.readdirSync(env.RUNNER_TOOL_CACHE)).toEqual([]);
    });

    it("finds the base's OpenAPI document where it was before it moved", () => {
        const at =
            (...present) =>
            (object) =>
                present.includes(object);
        expect(baseDocument("b", at("b:src/api/v1/openapi.yaml"))).toBe("src/api/v1/openapi.yaml");
        expect(baseDocument("b", at("b:src/server/api/v1/openapi.yaml"))).toBe("src/server/api/v1/openapi.yaml");
        expect(baseDocument("b", at())).toBeUndefined();
    });
});

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { installKey } from "./install-cache.mjs";

const script = path.resolve(import.meta.dirname, "install-cache.mjs");

function temporary(context) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fp-install-cache-"));
    context.onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

/** A checkout with the files the key reads. */
function checkout(parent, name, { lockfile = "lock 1\n", version = "1.0.0", scripts = {} } = {}) {
    const root = path.join(parent, name);
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
    };
    write("package.json", JSON.stringify({ name: "fastploy", version, scripts, dependencies: { left: "1.0.0" } }));
    write("yarn.lock", lockfile);
    write(".yarnrc.yml", "enableScripts: false\n");
    write(".nvmrc", "26.13.1\n");
    write("prisma/schema.prisma", "model User { id String @id }\n");
    write(".yarn/patches/left.patch", "--- a\n+++ b\n");
    return root;
}

describe("installKey", () => {
    it("changes with what the install reads, not with the release version or other scripts", (context) => {
        const parent = temporary(context);
        const key = installKey(checkout(parent, "a"));
        expect(installKey(checkout(parent, "b", { version: "2.0.0" }))).toBe(key);
        expect(installKey(checkout(parent, "lint", { scripts: { lint: "biome check" } }))).toBe(key);
        const generate = { "prisma-generate": "prisma generate --no-hints" };
        expect(installKey(checkout(parent, "generate", { scripts: generate }))).not.toBe(key);
        const postinstall = { postinstall: "node setup.js" };
        expect(installKey(checkout(parent, "postinstall", { scripts: postinstall }))).not.toBe(key);
        expect(installKey(checkout(parent, "c", { lockfile: "lock 2\n" }))).not.toBe(key);
        const patched = checkout(parent, "d");
        fs.writeFileSync(path.join(patched, ".yarn/patches/right.patch"), "patch");
        expect(installKey(patched)).not.toBe(key);
        const migrated = checkout(parent, "e");
        fs.appendFileSync(path.join(migrated, "prisma/schema.prisma"), "model Team { id String @id }\n");
        expect(installKey(migrated)).not.toBe(key);
    });

    it("prints the checkout's key for the setup action", async () => {
        const { stdout } = await promisify(execFile)(process.execPath, [script]);
        expect(stdout).toBe(`${installKey(path.resolve(import.meta.dirname, ".."))}\n`);
    });
});

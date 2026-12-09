import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { evict, installKey, restore, save } from "./install-cache.mjs";

const script = path.resolve(import.meta.dirname, "install-cache.mjs");
const HOUR = 60 * 60 * 1000;

function temporary(context) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fp-install-cache-"));
    context.onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

/** A checkout with the files the key reads, installed when `installed` is set. */
function checkout(parent, name, { installed = true, lockfile = "lock 1\n", version = "1.0.0", scripts = {} } = {}) {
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
    if (installed) {
        write("node_modules/left/index.js", "module.exports = 1;\n");
        write("node_modules/.prisma/client/index.js", "generated\n");
        write("node_modules/.yarn-state.yml", "__metadata:\n");
        write("node_modules/.cache/jiti/entry.json", "{}\n");
        write(".yarn/install-state.gz", "state");
        fs.mkdirSync(path.join(root, "node_modules/.bin"));
        fs.symlinkSync("../left/index.js", path.join(root, "node_modules/.bin/left"));
    }
    return root;
}

const silent = () => {};
const inode = (file) => fs.statSync(file).ino;
const writable = (file) => (fs.statSync(file).mode & 0o222) !== 0;

describe("installKey", () => {
    it("changes with what the install reads, not with the release version or other scripts", (context) => {
        const parent = temporary(context);
        const key = installKey(checkout(parent, "a", { installed: false }));
        expect(installKey(checkout(parent, "b", { installed: false, version: "2.0.0" }))).toBe(key);
        expect(installKey(checkout(parent, "lint", { installed: false, scripts: { lint: "biome check" } }))).toBe(key);
        const generate = { "prisma-generate": "prisma generate --no-hints" };
        expect(installKey(checkout(parent, "generate", { installed: false, scripts: generate }))).not.toBe(key);
        const postinstall = { postinstall: "node setup.js" };
        expect(installKey(checkout(parent, "postinstall", { installed: false, scripts: postinstall }))).not.toBe(key);
        expect(installKey(checkout(parent, "c", { installed: false, lockfile: "lock 2\n" }))).not.toBe(key);
        const patched = checkout(parent, "d", { installed: false });
        fs.writeFileSync(path.join(patched, ".yarn/patches/right.patch"), "patch");
        expect(installKey(patched)).not.toBe(key);
        const migrated = checkout(parent, "e", { installed: false });
        fs.appendFileSync(path.join(migrated, "prisma/schema.prisma"), "model Team { id String @id }\n");
        expect(installKey(migrated)).not.toBe(key);
    });
});

describe("save and restore", () => {
    it("gives another checkout its own folders, linking read-only files and copying what tools rewrite", (context) => {
        const parent = temporary(context);
        const store = path.join(parent, "store");
        const first = checkout(parent, "first");
        save(first, store, silent);
        const entry = path.join(store, installKey(first));
        expect(fs.existsSync(path.join(entry, "node_modules/.cache"))).toBe(false);
        expect(writable(path.join(first, "node_modules/left/index.js"))).toBe(false);

        const second = checkout(parent, "second", { installed: false });
        const lines = [];
        expect(restore(second, store, (line) => lines.push(line))).toBe(true);
        expect(lines).toEqual([expect.stringMatching(/^Restored 3 files of key [0-9a-f]{32} from /)]);
        const modules = path.join(second, "node_modules");
        expect(inode(path.join(modules, "left/index.js"))).toBe(inode(path.join(entry, "node_modules/left/index.js")));
        expect(() => fs.writeFileSync(path.join(modules, "left/index.js"), "changed")).toThrow(/EACCES/);
        // A new file, a deleted one and the copied ones stay in this checkout.
        fs.writeFileSync(path.join(modules, "left/cache.json"), "{}");
        fs.rmSync(path.join(modules, "left/index.js"));
        fs.writeFileSync(path.join(modules, ".prisma/client/index.js"), "generated again\n");
        fs.writeFileSync(path.join(modules, ".yarn-state.yml"), "changed\n");
        expect(fs.readdirSync(path.join(entry, "node_modules/left"))).toEqual(["index.js"]);
        expect(fs.readFileSync(path.join(entry, "node_modules/.prisma/client/index.js"), "utf8")).toBe("generated\n");
        expect(fs.readFileSync(path.join(entry, "node_modules/.yarn-state.yml"), "utf8")).toBe("__metadata:\n");
        expect(fs.readlinkSync(path.join(modules, ".bin/left"))).toBe("../left/index.js");
        expect(fs.readFileSync(path.join(second, ".yarn/install-state.gz"), "utf8")).toBe("state");
    });

    it("misses a key no job stored, and leaves the checkout to the install", (context) => {
        const parent = temporary(context);
        const store = path.join(parent, "store");
        save(checkout(parent, "first"), store, silent);
        const other = checkout(parent, "other", { installed: false, lockfile: "lock 2\n" });
        const lines = [];
        expect(restore(other, store, (line) => lines.push(line))).toBe(false);
        expect(lines).toEqual([`No stored dependencies for key ${installKey(other)}; installing.`]);
        expect(fs.existsSync(path.join(other, "node_modules"))).toBe(false);
        expect(restore(other, path.join(parent, "no-store"), silent)).toBe(false);
    });

    it("installs when a stored key fails to restore, without leaving half a node_modules", (context) => {
        const parent = temporary(context);
        const store = path.join(parent, "store");
        const first = checkout(parent, "first");
        save(first, store, silent);
        fs.rmSync(path.join(store, installKey(first), "install-state.gz"));
        const second = checkout(parent, "second", { installed: false });
        const lines = [];
        expect(restore(second, store, (line) => lines.push(line))).toBe(false);
        expect(lines[0]).toMatch(/^::warning title=Dependency store::Restoring key [0-9a-f]{32} failed \(ENOENT/);
        expect(fs.existsSync(path.join(second, "node_modules"))).toBe(false);
    });

    it("keeps the key the first job stored when two installed it at once", (context) => {
        const parent = temporary(context);
        const store = path.join(parent, "store");
        save(checkout(parent, "first"), store, silent);
        const second = checkout(parent, "second");
        fs.writeFileSync(path.join(second, "node_modules/left/index.js"), "second\n");
        const lines = [];
        save(second, store, (line) => lines.push(line));
        expect(lines).toEqual([`Another job stored key ${installKey(second)} first.`]);
        const entry = path.join(store, installKey(second));
        expect(fs.readFileSync(path.join(entry, "node_modules/left/index.js"), "utf8")).toBe("module.exports = 1;\n");
        expect(fs.readdirSync(store)).toEqual([installKey(second)]);
    });
});

describe("evict", () => {
    it("keeps the newest keys and what running jobs are writing, and removes the rest", (context) => {
        const store = temporary(context);
        const now = Date.now();
        const make = (name, age) => {
            fs.mkdirSync(path.join(store, name, "node_modules"), { recursive: true });
            fs.writeFileSync(path.join(store, name, "node_modules/file"), name);
            fs.chmodSync(path.join(store, name, "node_modules/file"), 0o444);
            const time = new Date(now - age);
            fs.utimesSync(path.join(store, name), time, time);
        };
        make("a", 4 * HOUR);
        make("b", 1 * HOUR);
        make("c", 3 * HOUR);
        make("d", 2 * HOUR);
        make(".tmp-e-1", 3 * HOUR);
        make(".tmp-f-1", 0.5 * HOUR);
        evict(store, { keep: 2, now });
        expect(fs.readdirSync(store).sort()).toEqual([".tmp-f-1", "b", "d"]);
    });

    it("runs from the command line, where a failed save only warns", async (context) => {
        const store = path.join(temporary(context), "store");
        fs.writeFileSync(path.join(path.dirname(store), "store"), "a file, not a folder");
        const { stdout } = await promisify(execFile)(process.execPath, [script, "save", store]);
        expect(stdout).toMatch(/^::warning title=Dependency store::Storing the dependencies failed: /);
        await expect(promisify(execFile)(process.execPath, [script, "fetch", store])).rejects.toMatchObject({
            code: 2,
        });
    });

    it("prints the checkout's key for the Actions cache of fresh runners", async () => {
        const { stdout } = await promisify(execFile)(process.execPath, [script, "key"]);
        expect(stdout).toBe(`${installKey(path.resolve(import.meta.dirname, ".."))}\n`);
    });
});

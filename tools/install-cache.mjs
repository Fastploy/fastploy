#!/usr/bin/env node
/**
 * One store of installed dependencies per CI VM, so the jobs of a pull request install them once per lockfile instead
 * of once each. The setup action (.github/actions/setup) runs it on self-hosted runners:
 *
 *   node tools/install-cache.mjs restore STORE   links the stored node_modules of this checkout's key into it; exits 1
 *                                                 when the store has none, and the action installs instead
 *   node tools/install-cache.mjs save STORE      after `yarn install` and `yarn prisma-generate`, stores node_modules
 *                                                 under the key and removes all but the newest keys
 *   node tools/install-cache.mjs key             prints the key, which the action also uses for the Actions cache of
 *                                                 GitHub-hosted and Blacksmith runners
 *
 * The key hashes everything the install and the Prisma client are made from: the manifest without its version (every
 * release changes it) and without the scripts the install never runs, the lockfile, Yarn's settings and patches, the
 * Node version and platform, and the Prisma schema. A key is published whole: written to a temporary folder, then renamed, so a job
 * sees a complete key or none, and two jobs that installed the same key at once keep the first.
 *
 * Each job gets its own folders whose files are hard links to the store's, so restoring 1.6 GB takes a few seconds on
 * the VM's ext4 disk, which has no reflinks. The stored files are read-only, so a tool that rewrites a file in place
 * fails with EACCES instead of changing every job's copy; the two that do (`prisma generate` and `yarn install`) get
 * private copies of their files (COPIED). Nothing a job creates under node_modules reaches the store, and a store
 * that fails to restore falls back to a normal install.
 */
import { createHash, randomUUID } from "node:crypto";
import {
    chmodSync,
    copyFileSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    renameSync,
    rmSync,
    symlinkSync,
    utimesSync,
} from "node:fs";
import path from "node:path";

/** Bump to drop every stored key, when what a key holds changes. */
const FORMAT = 1;
/** Stored keys kept, the most recently used: the lockfiles of main and of the pull requests in flight. */
const KEEP = 3;
/** A temporary folder older than the longest job was left by a cancelled one. */
const STALE_MS = 2 * 60 * 60 * 1000;
/** Top-level node_modules entries the store never keeps: caches the install's tools write (jiti's, under .cache). */
const SKIPPED = new Set([".cache"]);
/** Top-level node_modules entries each job copies instead of linking, because a tool rewrites their files in place. */
const COPIED = new Set([".prisma", ".yarn-state.yml"]);
/** Yarn's install state, which `yarn run` reads; restored as a copy beside node_modules. */
const INSTALL_STATE = path.join(".yarn", "install-state.gz");
/** The manifest's scripts the install and the setup action run; the others leave node_modules alone. */
const INSTALL_SCRIPTS = new Set(["preinstall", "install", "postinstall", "prepare", "prisma-generate"]);
const KEY_FILES = [".nvmrc", ".yarnrc.yml", "yarn.lock", "prisma/schema.prisma", "prisma.config.ts"];

const remove = (target) => rmSync(target, { recursive: true, force: true });

/** The key of the dependencies the checkout at `root` installs. */
export function installKey(root) {
    const hash = createHash("sha256");
    const add = (name, content) => hash.update(`${name}\0${content.length}\0`).update(content);
    add("environment", `${FORMAT} ${process.version} ${process.platform} ${process.arch}`);
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    delete manifest.version;
    manifest.scripts = Object.fromEntries(
        Object.entries(manifest.scripts ?? {}).filter(([name]) => INSTALL_SCRIPTS.has(name)),
    );
    add("package.json", JSON.stringify(manifest));
    for (const file of KEY_FILES) {
        const absolute = path.join(root, file);
        add(file, existsSync(absolute) ? readFileSync(absolute) : "");
    }
    const patches = path.join(root, ".yarn", "patches");
    for (const name of existsSync(patches) ? readdirSync(patches).sort() : []) {
        add(`.yarn/patches/${name}`, readFileSync(path.join(patches, name)));
    }
    return hash.digest("hex").slice(0, 32);
}

/** Places one file: a copy, or a hard link that is made read-only when the store keeps it. */
function placeFile(from, to, { readOnly, copy }) {
    if (copy) return copyFileSync(from, to);
    linkSync(from, to);
    if (readOnly) chmodSync(to, lstatSync(to).mode & 0o555);
}

/**
 * Recreates the tree `source` at `target`: folders are new, files are hard links, made read-only when `readOnly`, or
 * copies under the top-level names in COPIED. Returns the number of files.
 */
function linkTree(source, target, { readOnly, top = true, copy = false }) {
    mkdirSync(target);
    let files = 0;
    for (const entry of readdirSync(source, { withFileTypes: true })) {
        if (top && SKIPPED.has(entry.name)) continue;
        const from = path.join(source, entry.name);
        const to = path.join(target, entry.name);
        const copied = copy || (top && COPIED.has(entry.name));
        if (entry.isDirectory()) files += linkTree(from, to, { readOnly, top: false, copy: copied });
        else if (entry.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
        else {
            placeFile(from, to, { readOnly, copy: copied });
            files += 1;
        }
    }
    return files;
}

/** Links the stored dependencies of this checkout into it. Returns false when the store has none or restoring failed. */
export function restore(root, store, log = console.log) {
    const key = installKey(root);
    const entry = path.join(store, key);
    if (!existsSync(entry)) {
        log(`No stored dependencies for key ${key}; installing.`);
        return false;
    }
    const modules = path.join(root, "node_modules");
    const started = Date.now();
    try {
        remove(modules);
        const files = linkTree(path.join(entry, "node_modules"), modules, { readOnly: false });
        mkdirSync(path.join(root, ".yarn"), { recursive: true });
        copyFileSync(path.join(entry, "install-state.gz"), path.join(root, INSTALL_STATE));
        const now = new Date();
        utimesSync(entry, now, now);
        log(`Restored ${files} files of key ${key} from ${store} in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
        return true;
    } catch (error) {
        // Another job's eviction, or a store damaged by hand: install as if the key were missing.
        remove(modules);
        remove(path.join(root, INSTALL_STATE));
        log(`::warning title=Dependency store::Restoring key ${key} failed (${error.message}); installing.`);
        return false;
    }
}

/** Removes every key but the `KEEP` newest, and the temporary folders cancelled jobs left. */
export function evict(store, { keep = KEEP, now = Date.now() } = {}) {
    const entries = readdirSync(store).map((name) => ({ name, time: lstatSync(path.join(store, name)).mtimeMs }));
    const stale = entries.filter(({ name, time }) => name.startsWith(".") && now - time > STALE_MS);
    const old = entries
        .filter(({ name }) => !name.startsWith("."))
        .sort((a, b) => b.time - a.time)
        .slice(keep);
    for (const { name } of stale) remove(path.join(store, name));
    for (const { name } of old) {
        // Renamed first, so a job that lists the store never starts on a key that is half removed.
        const trash = path.join(store, `.trash-${name}-${randomUUID()}`);
        try {
            renameSync(path.join(store, name), trash);
        } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
        }
        remove(trash);
    }
}

/** Publishes the checkout's node_modules under `key`: linked into a temporary folder, then renamed whole. */
function publish(root, store, key, log) {
    const temporary = path.join(store, `.tmp-${key}-${randomUUID()}`);
    try {
        mkdirSync(temporary);
        const files = linkTree(path.join(root, "node_modules"), path.join(temporary, "node_modules"), {
            readOnly: true,
        });
        copyFileSync(path.join(root, INSTALL_STATE), path.join(temporary, "install-state.gz"));
        renameSync(temporary, path.join(store, key));
        log(`Stored ${files} files under key ${key} in ${store}.`);
    } catch (error) {
        remove(temporary);
        if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
        log(`Another job stored key ${key} first.`);
    }
}

/** Stores the checkout's installed dependencies under its key, unless another job stored them first. */
export function save(root, store, log = console.log) {
    const key = installKey(root);
    const entry = path.join(store, key);
    mkdirSync(store, { recursive: true });
    if (existsSync(entry)) log(`Another job stored key ${key} first.`);
    else publish(root, store, key, log);
    const now = new Date();
    utimesSync(entry, now, now);
    evict(store);
}

if (import.meta.main) {
    const [command, store] = process.argv.slice(2);
    const root = path.resolve(import.meta.dirname, "..");
    if (command === "key") {
        console.log(installKey(root));
        process.exit(0);
    }
    if (!store || !["restore", "save"].includes(command)) {
        console.error("Usage: node tools/install-cache.mjs key | restore|save STORE");
        process.exit(2);
    }
    if (command === "restore") process.exitCode = restore(root, path.resolve(store)) ? 0 : 1;
    else {
        try {
            save(root, path.resolve(store));
        } catch (error) {
            // The job already has its dependencies; the next one installs again.
            console.log(`::warning title=Dependency store::Storing the dependencies failed: ${error.message}`);
        }
    }
}

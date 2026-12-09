#!/usr/bin/env node
/**
 * The key of the Actions cache that holds a checkout's installed dependencies. The setup action (.github/actions/setup)
 * restores node_modules and Yarn's install state under it, or installs and saves them:
 *
 *   node tools/install-cache.mjs    prints the key
 *
 * The key hashes everything the install and the Prisma client are made from: the manifest without its version (every
 * release changes it) and without the scripts the install never runs, the lockfile, Yarn's settings and patches, the
 * Node version and platform, and the Prisma schema.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Bump to drop every cached key, when what a key holds changes. */
const FORMAT = 1;
/** The manifest's scripts the install and the setup action run; the others leave node_modules alone. */
const INSTALL_SCRIPTS = new Set(["preinstall", "install", "postinstall", "prepare", "prisma-generate"]);
const KEY_FILES = [".nvmrc", ".yarnrc.yml", "yarn.lock", "prisma/schema.prisma", "prisma.config.ts"];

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

if (import.meta.main) {
    console.log(installKey(path.resolve(import.meta.dirname, "..")));
}

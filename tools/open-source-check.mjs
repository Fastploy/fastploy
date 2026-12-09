#!/usr/bin/env node
/**
 * The repository is public, so every tracked file is published. This check fails on what must not be:
 * - names of our own machines, hosting providers, accounts and products, and of the project Fastploy started from.
 *   They are compared as hashes of words and runs of up to three words, so this file does not publish them itself;
 * - personal email addresses: addresses at personal mail providers, and GitHub's noreply addresses, which name an
 *   account;
 * - files over 5 MB, and compiled Mach-O or ELF binaries, which belong in a release, not in the source;
 * - with --gitleaks, the secrets gitleaks' own rules find, with the allowlists in .gitleaks.toml, run by the build
 *   tools/pinned-tools.mjs pins.
 *
 *   node tools/open-source-check.mjs [--gitleaks]
 *
 * To block another name, add the first 16 hex digits of the SHA-256 of its lowercase words joined by "-" (for
 * "Some Host 01", of "some-host-01") with a label that does not repeat it.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    closeSync,
    cpSync,
    existsSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readSync,
    rmSync,
    statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installTool } from "./pinned-tools.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The blocked names, by hash. */
export const PRIVATE_NAMES = new Map([
    ["5f726232607d9c9e", "the owner's account"],
    ["f5a782b2e61be67d", "the owner's machine"],
    ["a22d18b38a11d995", "the owner's machine"],
    ["b15a2be638e2235b", "the owner's machine"],
    ["645e3597571c5c8b", "a hosting provider"],
    ["9790b8f4a5994bc8", "a hosting provider"],
    ["fc70793a866fc9ac", "the owner's organization"],
    ["ba85bc58d459ecb2", "the owner's organization"],
    ["fa48f79aee7450c5", "the owner's product"],
    ["3dca497f47305eb8", "the owner's product"],
    ["f299507a72b0c222", "the owner's product"],
    ["54132e9c860d0cc9", "the owner's product"],
    ["25d365eafe8102aa", "the owner's product"],
    ["f35a75db84e45cd1", "the internal Compute"],
    ["a4728387a99e11ee", "a CI runner"],
    ["603390eb58eba040", "a CI runner"],
    ["26eb02117d2e62af", "a CI runner"],
    ["74a3be95b4d6e858", "a test-bed Server"],
    ["f3412fa837ddcad6", "a test-bed Server"],
    ["4026e31b27d9210d", "a test-bed Server"],
    ["4ac74c346648a08f", "a hypervisor"],
    ["06d48dd91e51097c", "the project Fastploy started from"],
    ["fa28917a23e9acad", "the project Fastploy started from"],
]);

export const nameHash = (words) => createHash("sha256").update(words).digest("hex").slice(0, 16);

/** The longest blocked name, in words. */
const MAX_WORDS = 3;

const PERSONAL_MAIL = new Set([
    "gmail.com",
    "googlemail.com",
    "icloud.com",
    "me.com",
    "mac.com",
    "outlook.com",
    "hotmail.com",
    "live.com",
    "msn.com",
    "yahoo.com",
    "ymail.com",
    "aol.com",
    "gmx.de",
    "gmx.net",
    "gmx.com",
    "web.de",
    "proton.me",
    "protonmail.com",
    "pm.me",
    "hey.com",
    "fastmail.com",
    "zoho.com",
    "yandex.com",
    "mail.com",
    "users.noreply.github.com",
]);
const EMAIL = /[\w.%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** The first four bytes of a Mach-O (32 and 64 bit, both byte orders, and universal) or ELF binary. */
const BINARY_MAGIC = new Map([
    ["feedface", "Mach-O"],
    ["feedfacf", "Mach-O"],
    ["cefaedfe", "Mach-O"],
    ["cffaedfe", "Mach-O"],
    ["cafebabe", "universal Mach-O"],
    ["7f454c46", "ELF"],
]);

/** Every blocked name and personal address in one file's text, as `line: reason`. */
export function findInText(text, names = PRIVATE_NAMES) {
    const findings = [];
    const hashes = new Map();
    const blocked = (words) => {
        if (!hashes.has(words)) hashes.set(words, names.get(nameHash(words)));
        return hashes.get(words);
    };
    text.split("\n").forEach((line, index) => {
        const words = line.toLowerCase().match(/[a-z0-9]+/g) ?? [];
        for (let start = 0; start < words.length; start++) {
            for (let end = start + 1; end <= Math.min(words.length, start + MAX_WORDS); end++) {
                const label = blocked(words.slice(start, end).join("-"));
                if (label) findings.push(`${index + 1}: names ${label}`);
            }
        }
        for (const [, domain] of line.matchAll(EMAIL)) {
            if (PERSONAL_MAIL.has(domain.toLowerCase())) findings.push(`${index + 1}: a personal email address`);
        }
    });
    return [...new Set(findings)];
}

/** Why the file's first bytes and size keep it out, if they do. */
export function findInFile(size, head) {
    const findings = [];
    if (size > MAX_FILE_BYTES) findings.push(`${(size / 1024 / 1024).toFixed(1)} MB, more than 5 MB`);
    const kind = BINARY_MAGIC.get(head.subarray(0, 4).toString("hex"));
    if (kind) findings.push(`a compiled ${kind} binary`);
    return findings;
}

function readHead(file) {
    const head = Buffer.alloc(4);
    const descriptor = openSync(file, "r");
    try {
        readSync(descriptor, head, 0, 4, 0);
    } finally {
        closeSync(descriptor);
    }
    return head;
}

/** The tracked files that exist in the working tree. */
function trackedFiles(root) {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
        .split("\0")
        .filter((file) => file && existsSync(path.join(root, file)) && statSync(path.join(root, file)).isFile());
}

/** Every finding in the tracked files, as `file[:line]: reason`. */
export function checkRepository(root = ROOT) {
    return trackedFiles(root).flatMap((file) => {
        const absolute = path.join(root, file);
        const { size } = statSync(absolute);
        const found = findInFile(size, readHead(absolute)).map((reason) => `${file}: ${reason}`);
        if (found.length > 0) return found;
        const bytes = readFileSync(absolute);
        if (bytes.includes(0)) return [];
        return findInText(bytes.toString("utf8")).map((finding) => `${file}:${finding}`);
    });
}

/** gitleaks over a copy of the tracked files, so nothing untracked (node_modules, .env) is scanned. */
async function gitleaks(root = ROOT) {
    const binary = await installTool("gitleaks");
    const copy = mkdtempSync(path.join(os.tmpdir(), "fastploy-gitleaks-"));
    try {
        for (const file of trackedFiles(root)) cpSync(path.join(root, file), path.join(copy, file));
        execFileSync(
            binary,
            ["dir", ".", "--config", path.join(root, ".gitleaks.toml"), "--no-banner", "--redact", "--exit-code", "1"],
            { cwd: copy, stdio: "inherit" },
        );
    } finally {
        rmSync(copy, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    const findings = checkRepository();
    for (const finding of findings) console.error(finding);
    if (findings.length > 0) {
        console.error(`${findings.length} finding(s): the repository is public (tools/open-source-check.mjs).`);
        process.exitCode = 1;
    }
    if (process.argv.includes("--gitleaks")) {
        try {
            await gitleaks();
        } catch (error) {
            console.error(error.status === undefined ? error.message : "gitleaks found secrets.");
            process.exitCode = 1;
        }
    }
}

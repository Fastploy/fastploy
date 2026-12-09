import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
    checkRepository,
    findInFile,
    findInText,
    MAX_FILE_BYTES,
    nameHash,
    PRIVATE_NAMES,
} from "./open-source-check.mjs";

/** Written apart, so this file holds no personal address itself. */
const AT = "@";

// Made-up names: the real ones are only in PRIVATE_NAMES, as hashes.
const names = new Map([
    [nameHash("acme-host-01"), "a test host"],
    [nameHash("big-corp"), "a test organization"],
]);

describe("the open-source check", () => {
    it("blocks names only as hashes, each with a label", () => {
        for (const [hash, label] of PRIVATE_NAMES) {
            expect(hash).toMatch(/^[0-9a-f]{16}$/);
            expect(label).toMatch(/^(the|a) /);
        }
    });

    it("finds a blocked name whatever its case and separators, also inside a longer name", () => {
        const text = [
            "ssh root@acme-host-01 true",
            "Servers of Big Corp and BIG_CORP",
            "https://draw-io-acme-host-01.example.com",
            "acme-host-011 and acme host 2 are other names",
        ].join("\n");
        expect(findInText(text, names)).toEqual([
            "1: names a test host",
            "2: names a test organization",
            "3: names a test host",
        ]);
    });

    it("finds personal email addresses, not those of example or service domains", () => {
        const text = [
            `Author: Someone <someone.else+tag${AT}Gmail.com>`,
            "owner@example.com, ops@fastploy.com, git@github.com",
            `12345+someone${AT}users.noreply.github.com`,
        ].join("\n");
        expect(findInText(text, names)).toEqual(["1: a personal email address", "3: a personal email address"]);
    });

    it("keeps out files over 5 MB and compiled Mach-O and ELF binaries", () => {
        const head = (hex) => Buffer.from(hex, "hex");
        expect(findInFile(MAX_FILE_BYTES, head("23212f62"))).toEqual([]);
        expect(findInFile(MAX_FILE_BYTES + 1, head("23212f62"))).toEqual(["5.0 MB, more than 5 MB"]);
        expect(findInFile(100, head("7f454c46"))).toEqual(["a compiled ELF binary"]);
        expect(findInFile(100, head("cffaedfe"))).toEqual(["a compiled Mach-O binary"]);
        expect(findInFile(100, head("cafebabe"))).toEqual(["a compiled universal Mach-O binary"]);
    });

    describe("over a repository", () => {
        const root = mkdtempSync(path.join(os.tmpdir(), "fastploy-open-source-"));
        afterAll(() => rmSync(root, { recursive: true, force: true }));

        it("checks every tracked file and nothing untracked", () => {
            const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
            git("init", "--quiet");
            mkdirSync(path.join(root, "bin"));
            writeFileSync(path.join(root, "README.md"), "# Clean\n\nNothing private here.\n");
            writeFileSync(path.join(root, "contact.md"), `Write to\nsomeone${AT}hotmail.com\n`);
            writeFileSync(path.join(root, "bin", "tool"), Buffer.from("7f454c460201010000", "hex"));
            writeFileSync(path.join(root, "large.json"), "");
            truncateSync(path.join(root, "large.json"), MAX_FILE_BYTES + 1024 * 1024);
            git("add", ".");
            writeFileSync(path.join(root, "untracked.md"), `someone${AT}hotmail.com\n`);

            expect(checkRepository(root).toSorted()).toEqual([
                "bin/tool: a compiled ELF binary",
                "contact.md:2: a personal email address",
                "large.json: 6.0 MB, more than 5 MB",
            ]);
        });
    });

    it("runs with gitleaks on every pull request, documentation alone included, and holds the merge", () => {
        const { jobs } = parse(
            readFileSync(path.join(import.meta.dirname, "..", ".github/workflows/tests.yml"), "utf8"),
        );
        expect(jobs.public.needs).toBe("changes");
        expect(jobs.public.if).toBeUndefined();
        expect(jobs.public.steps.map((step) => step.run).filter(Boolean)).toEqual([
            "node tools/open-source-check.mjs --gitleaks",
        ]);
        expect(jobs.ready.needs).toContain("public");
    });
});

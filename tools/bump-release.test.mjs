import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    bumpFor,
    bumpRelease,
    changelogSection,
    latestVersion,
    nextVersion,
    parseCommit,
    withSection,
} from "./bump-release.mjs";

const commit = (subject, body = "") => ({ sha: "0123456789abcdef0123456789abcdef01234567", subject, body });

describe("release bump", () => {
    it("reads a Conventional Commit, and a breaking change from ! or the footer", () => {
        expect(parseCommit(commit("feat(domains): require a platform domain (#12)"))).toMatchObject({
            type: "feat",
            scope: "domains",
            description: "require a platform domain (#12)",
            breaking: false,
        });
        expect(parseCommit(commit("fix!: drop the old route")).breaking).toBe(true);
        expect(parseCommit(commit("refactor: x", "BREAKING CHANGE: the API moved")).breaking).toBe(true);
        expect(parseCommit(commit("Merge branch 'x'"))).toBeUndefined();
    });

    it("before 1.0, makes a feat or a breaking change a minor bump and a fix a patch", () => {
        expect(bumpFor("0.59.0", [commit("fix: a"), commit("feat: b")])).toBe("minor");
        expect(bumpFor("0.59.0", [commit("fix!: a")])).toBe("minor");
        expect(bumpFor("0.59.0", [commit("fix: a"), commit("docs: b")])).toBe("patch");
        expect(bumpFor("0.59.0", [commit("perf: a")])).toBe("patch");
        expect(bumpFor("0.59.0", [commit("build(deps): a")])).toBe("patch");
        // Dependency and security updates deploy, whatever type their tool gives them.
        expect(bumpFor("0.59.0", [commit("chore(deps): bump the npm group")])).toBe("patch");
        expect(bumpFor("1.2.3", [commit("feat!: a")])).toBe("major");
        expect(nextVersion("0.59.3", "minor")).toBe("0.60.0");
        expect(nextVersion("0.59.3", "patch")).toBe("0.59.4");
        expect(nextVersion("1.2.3", "major")).toBe("2.0.0");
    });

    it("counts a breaking change only on a type that releases", () => {
        expect(bumpFor("0.59.0", [commit("ci!: one-step release")])).toBeUndefined();
        expect(bumpFor("0.59.0", [commit("ci!: one-step release"), commit("fix: a")])).toBe("patch");
        expect(bumpFor("1.2.3", [commit("docs: a", "BREAKING CHANGE: moved")])).toBeUndefined();
        expect(bumpFor("1.2.3", [commit("fix!: a")])).toBe("major");
    });

    it("releases nothing for docs, chore, test, ci and refactor alone, unless forced", () => {
        const quiet = ["docs: a", "chore: b", "test: c", "ci: d", "refactor: e", "chore(release): v0.59.0"].map((s) =>
            commit(s),
        );
        expect(bumpFor("0.59.0", quiet)).toBeUndefined();
        expect(bumpFor("0.59.0", [])).toBeUndefined();
        expect(bumpFor("0.59.0", quiet, { force: true })).toBe("patch");
        // A message that is not conventional may change anything.
        expect(bumpFor("0.59.0", [commit("Update things")])).toBe("patch");
    });

    it("finds the highest vX.Y.Z tag", () => {
        expect(latestVersion(["v0.9.0", "v0.10.0", "v0.10.0-rc.1", "other", "v0.2.11"])).toBe("0.10.0");
        expect(latestVersion([])).toBeUndefined();
    });

    it("writes the changelog section in Release Please's format, newest on top", () => {
        const section = changelogSection({
            version: "0.60.0",
            previous: "0.59.0",
            date: "2026-12-02",
            commits: [commit("feat(ci)!: one-step release (#401)"), commit("fix: a"), commit("docs: b")],
        });
        expect(section).toBe(
            [
                "## [0.60.0](https://github.com/Fastploy/fastploy/compare/v0.59.0...v0.60.0) (2026-12-02)",
                "",
                "### ⚠ BREAKING CHANGES",
                "",
                "* **ci:** one-step release ([#401](https://github.com/Fastploy/fastploy/issues/401)) ([0123456](https://github.com/Fastploy/fastploy/commit/0123456789abcdef0123456789abcdef01234567))",
                "",
                "### Features",
                "",
                "* **ci:** one-step release ([#401](https://github.com/Fastploy/fastploy/issues/401)) ([0123456](https://github.com/Fastploy/fastploy/commit/0123456789abcdef0123456789abcdef01234567))",
                "",
                "### Bug Fixes",
                "",
                "* a ([0123456](https://github.com/Fastploy/fastploy/commit/0123456789abcdef0123456789abcdef01234567))",
                "",
            ].join("\n"),
        );
        expect(withSection("# Changelog\n\n## [0.59.0](x)\n", "## [0.60.0](y)\n")).toBe(
            "# Changelog\n\n## [0.60.0](y)\n\n## [0.59.0](x)\n",
        );
    });
});

describe("bump-release in a repository", () => {
    const directories = [];
    afterEach(() => {
        for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
    });

    function repository() {
        const root = mkdtempSync(path.join(os.tmpdir(), "bump-release-"));
        directories.push(root);
        const git = (...args) =>
            execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
                cwd: root,
                encoding: "utf8",
            });
        mkdirSync(path.join(root, "tools"));
        mkdirSync(path.join(root, "agent"));
        for (const name of ["agent-version.mjs", "release-manifest.mjs"]) {
            copyFileSync(new URL(name, import.meta.url), path.join(root, "tools", name));
        }
        writeFileSync(path.join(root, "Dockerfile"), "FROM golang AS agent-builder\nRUN go build\n");
        writeFileSync(path.join(root, "agent/main.go"), "package main\n");
        writeFileSync(
            path.join(root, "agent/version.json"),
            `${JSON.stringify({ version: "0.58.0", inputsSha256: "a".repeat(64) }, null, 4)}\n`,
        );
        writeFileSync(path.join(root, "package.json"), '{\n    "name": "x",\n    "version": "0.59.0"\n}\n');
        writeFileSync(path.join(root, "CHANGELOG.md"), "# Changelog\n\n## [0.59.0](old) (2026-12-01)\n");
        git("init", "-q");
        git("add", ".");
        git("commit", "-qm", "chore(release): v0.59.0");
        git("tag", "v0.59.0");
        return { root, git };
    }
    const date = new Date("2026-12-02T10:00:00Z");

    it("releases nothing for docs alone, and a patch when forced", () => {
        const { root, git } = repository();
        writeFileSync(path.join(root, "README.md"), "x\n");
        git("add", ".");
        git("commit", "-qm", "docs: readme");
        expect(bumpRelease({ cwd: root, date })).toEqual({ releasable: false, version: "", previous: "0.59.0" });
        expect(bumpRelease({ cwd: root, date, force: true, dryRun: true })).toEqual({
            releasable: true,
            version: "0.59.1",
            previous: "0.59.0",
        });
        expect(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version).toBe("0.59.0");
    });

    it("writes the version, the Agent version and the changelog for a feat", () => {
        const { root, git } = repository();
        writeFileSync(path.join(root, "agent/main.go"), "package main\n// changed\n");
        git("add", ".");
        git("commit", "-qm", "feat(agent): something (#5)");
        expect(bumpRelease({ cwd: root, date })).toEqual({ releasable: true, version: "0.60.0", previous: "0.59.0" });
        expect(readFileSync(path.join(root, "package.json"), "utf8")).toBe(
            '{\n    "name": "x",\n    "version": "0.60.0"\n}\n',
        );
        expect(JSON.parse(readFileSync(path.join(root, "agent/version.json"), "utf8")).version).toBe("0.60.0");
        const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
        expect(changelog).toMatch(/^# Changelog\n\n## \[0\.60\.0\]\(.*v0\.59\.0\.\.\.v0\.60\.0\) \(2026-12-02\)\n/);
        expect(changelog).toContain("* **agent:** something ([#5]");
        expect(changelog).toContain("## [0.59.0](old)");
    });
});

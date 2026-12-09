#!/usr/bin/env node
/**
 * Decides the next release from the Conventional Commits since the latest vX.Y.Z tag, and writes it into the checkout:
 * package.json's version, agent/version.json (tools/agent-version.mjs) and a CHANGELOG.md section. The Release
 * workflow's prepare job commits that as `chore(release): vX.Y.Z` and tags it.
 *
 *   node tools/bump-release.mjs [--force] [--dry-run]
 *
 * Before 1.0 a feat or a breaking change is a minor bump and anything else releasable a patch; from 1.0 a breaking
 * change is a major one. Commits of only docs, chore, test, ci, refactor or style release nothing (`releasable=false`)
 * unless --force (a manual run with mode release) makes a patch of them; a dependency update (scope `deps`) is a patch
 * whatever its type, and a breaking change counts only on a type that releases. It prints `NAME=VALUE` lines for
 * GITHUB_OUTPUT: releasable, version and previous (the latest tag's version).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPOSITORY_URL = "https://github.com/Fastploy/fastploy";
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEADER = /^(?<type>[a-z]+)(?:\((?<scope>[^)]*)\))?(?<breaking>!)?: (?<description>.+)$/;
/** Types that change nothing a release ships. */
const NOT_RELEASED = new Set(["docs", "chore", "test", "ci", "refactor", "style"]);
/**
 * Whether a commit ships: a message that is not conventional may change anything, and a dependency update (scope
 * `deps`, whatever its type) changes what the images carry.
 */
const releases = (commit) => !commit || commit.scope === "deps" || !NOT_RELEASED.has(commit.type);
/** The changelog's sections, as Release Please wrote them; other types are not listed. */
const SECTIONS = [
    ["feat", "Features"],
    ["fix", "Bug Fixes"],
    ["perf", "Performance Improvements"],
    ["revert", "Reverts"],
];
const RELEASE_COMMIT = /^chore\(release\): v\d/;

/** A commit's type, scope, description and whether it breaks, or undefined for a message that is not conventional. */
export function parseCommit({ sha, subject, body = "" }) {
    const match = HEADER.exec(subject);
    if (!match) return undefined;
    const { type, scope, breaking, description } = match.groups;
    return { sha, type, scope, description, breaking: Boolean(breaking) || /^BREAKING[ -]CHANGE: /m.test(body) };
}

/** The highest vX.Y.Z of the tags, without its v, or undefined. */
export function latestVersion(tags) {
    const versions = tags.filter((tag) => TAG.test(tag)).map((tag) => tag.slice(1).split(".").map(Number));
    versions.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
    return versions[0]?.join(".");
}

/** The bump the commits call for: major, minor, patch, or undefined when nothing is released. */
export function bumpFor(version, commits, { force = false } = {}) {
    const parsed = commits.filter((commit) => !RELEASE_COMMIT.test(commit.subject)).map(parseCommit);
    const [major] = version.split(".").map(Number);
    // A breaking change to CI or the docs (`ci!:`) breaks nothing a release ships.
    if (parsed.some((commit) => commit?.breaking && releases(commit))) return major === 0 ? "minor" : "major";
    if (parsed.some((commit) => commit?.type === "feat")) return "minor";
    if (parsed.some(releases)) return "patch";
    return force ? "patch" : undefined;
}

export function nextVersion(version, bump) {
    const [major, minor, patch] = version.split(".").map(Number);
    if (bump === "major") return `${major + 1}.0.0`;
    if (bump === "minor") return `${major}.${minor + 1}.0`;
    return `${major}.${minor}.${patch + 1}`;
}

const pullRequestLinks = (text) =>
    text.replace(/\(#(\d+)\)/g, (_, number) => `([#${number}](${REPOSITORY_URL}/issues/${number}))`);

function entry({ sha, scope, description }) {
    const scoped = scope ? `**${scope}:** ` : "";
    return `* ${scoped}${pullRequestLinks(description)} ([${sha.slice(0, 7)}](${REPOSITORY_URL}/commit/${sha}))`;
}

/** The CHANGELOG.md section of a release, in Release Please's format. */
export function changelogSection({ version, previous, date, commits }) {
    const parsed = commits
        .filter((commit) => !RELEASE_COMMIT.test(commit.subject))
        .map(parseCommit)
        .filter(Boolean);
    const compare = previous
        ? `${REPOSITORY_URL}/compare/v${previous}...v${version}`
        : `${REPOSITORY_URL}/tree/v${version}`;
    const parts = [`## [${version}](${compare}) (${date})`];
    const breaking = parsed.filter((commit) => commit.breaking && releases(commit));
    if (breaking.length) parts.push(`### ⚠ BREAKING CHANGES\n\n${breaking.map(entry).join("\n")}`);
    for (const [type, title] of SECTIONS) {
        const own = parsed.filter((commit) => commit.type === type);
        if (own.length) parts.push(`### ${title}\n\n${own.map(entry).join("\n")}`);
    }
    return `${parts.join("\n\n")}\n`;
}

/** CHANGELOG.md with the section added on top, under its title. */
export function withSection(changelog, section) {
    const title = "# Changelog\n";
    const rest = changelog.startsWith(title) ? changelog.slice(title.length).replace(/^\n+/, "") : changelog;
    return `${title}\n${section}\n${rest}`;
}

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8" });

/** The commits after `tag` up to HEAD, oldest first; every commit when there is no tag. */
export function commitsSince(tag, cwd = ROOT) {
    const range = tag ? [`${tag}..HEAD`] : ["HEAD"];
    return git(["log", "--reverse", "--format=%H%x1f%s%x1f%b%x1e", ...range], cwd)
        .split("\x1e")
        .map((record) => record.replace(/^\n/, ""))
        .filter(Boolean)
        .map((record) => {
            const [sha, subject, body] = record.split("\x1f");
            return { sha, subject, body };
        });
}

/** Decides the release and, unless `dryRun`, writes it into the checkout at `cwd`. */
export function bumpRelease({ force = false, dryRun = false, cwd = ROOT, date = new Date() }) {
    const tags = git(["tag", "--merged", "HEAD", "--list", "v*"], cwd).split("\n").filter(Boolean);
    const packageFile = path.join(cwd, "package.json");
    const packageText = readFileSync(packageFile, "utf8");
    const previous = latestVersion(tags);
    const base = previous ?? JSON.parse(packageText).version;
    const commits = commitsSince(previous && `v${previous}`, cwd);
    const bump = bumpFor(base, commits, { force });
    if (!bump) return { releasable: false, version: "", previous: previous ?? "" };
    const version = nextVersion(base, bump);
    if (!dryRun) {
        writeFileSync(packageFile, packageText.replace(/("version":\s*")[^"]+(")/, `$1${version}$2`));
        const agent = execFileSync(process.execPath, [path.join(cwd, "tools/agent-version.mjs"), "next", version], {
            cwd,
            encoding: "utf8",
        });
        writeFileSync(path.join(cwd, "agent/version.json"), agent);
        const changelogFile = path.join(cwd, "CHANGELOG.md");
        const section = changelogSection({ version, previous, date: date.toISOString().slice(0, 10), commits });
        writeFileSync(changelogFile, withSection(readFileSync(changelogFile, "utf8"), section));
    }
    return { releasable: true, version, previous: previous ?? "" };
}

if (import.meta.main) {
    const { values } = parseArgs({ options: { force: { type: "boolean" }, "dry-run": { type: "boolean" } } });
    const result = bumpRelease({ force: values.force ?? false, dryRun: values["dry-run"] ?? false });
    process.stdout.write(
        `${Object.entries(result)
            .map(([name, value]) => `${name}=${value}`)
            .join("\n")}\n`,
    );
}

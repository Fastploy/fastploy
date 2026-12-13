#!/usr/bin/env node
/**
 * Keeps patterns we are removing from spreading. It counts files formatting dates or numbers outside src/shared/format,
 * and dashboard files that build a relative time and its hover by hand instead of with RelativeTime;
 * in the tests it counts fixed waits, limits on elapsed time, and Go's time.Sleep, which fail under load.
 *
 *     node tools/ratchet.mjs [--base REF]
 *
 * It counts the checkout and the commit where it left REF (origin/main by default; CI passes the pull request's
 * base), and fails when a count rose. No committed baseline holds the counts: a pull request that lowers one changes
 * nothing else, and the next is held to the lower count once it merges, so parallel pull requests never conflict here.
 * A metric with an `allowed` count fails above it whatever the base holds: a pattern already gone stays gone.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const isTest = (file) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(file) || file.includes("/__tests__/");
const SCRIPT = /\.[cm]?[jt]sx?$/;
const isSource = (file) => file.startsWith("src/") && SCRIPT.test(file) && !isTest(file);
const isTestScript = (file) => SCRIPT.test(file) && (isTest(file) || file.startsWith("e2e/"));
const isGoTest = (file) => file.endsWith("_test.go");
const occurrences =
    (pattern) =>
    ({ text }) =>
        text.match(pattern)?.length ?? 0;
// Dates and numbers are formatted in src/shared/format alone, in one format and the zone the person picked.
const INTL_FORMATTING = /\.toLocale(?:Date|Time)?String\(|new\s+Intl\.DateTimeFormat\b/;

/** A relative time with its absolute time added by hand as a title, which `RelativeTime` already gives every list. */
const HAND_MADE_RELATIVE_TIME = /title=\{[^}]*formatDateTime\([\s\S]{0,200}?formatRelativeTime\(/;

/** A wait for a time instead of a condition: Playwright's waitForTimeout, a promise of setTimeout, or awaited sleep. */
const FIXED_WAIT = /\bwaitForTimeout\(|\bsetTimeout\(\s*(?:resolve|res|r|done)\b|\bawait\s+(?:sleep|delay)\(/g;
/** An upper limit on elapsed time: toBeLessThan on a clock reading or a duration, or `<` on an elapsed time. */
const ELAPSED_LIMIT =
    /(?:Date\.now\(\)|performance\.now\(\)|getTime\(\)\s*-|\b(?:started|elapsed\w*|duration\w*|took|\w+At)\b|\.seconds\b|\w+Seconds\()[^;\n]*\.toBeLessThan(?:OrEqual)?\(|(?:Date\.now\(\)\s*-\s*\w+|\belapsed\w*)\s*<=?\s*[\w(]/g;

/**
 * Each metric: the files it reads and what it counts in one, a boolean for a file that counts once, and for a pattern
 * removed everywhere the count it may never pass.
 */
export const METRICS = {
    testFixedWaits: {
        label: "fixed waits in tests (setTimeout, sleep or waitForTimeout as the wait; wait for a condition)",
        files: isTestScript,
        counts: occurrences(FIXED_WAIT),
    },
    testElapsedLimits: {
        label: "limits on elapsed time in tests (toBeLessThan or < on a duration)",
        files: isTestScript,
        counts: occurrences(ELAPSED_LIMIT),
    },
    goTestSleeps: {
        label: "time.Sleep calls in Go tests",
        files: isGoTest,
        counts: occurrences(/\btime\.Sleep\(/g),
    },
    handMadeRelativeTimes: {
        label: "dashboard files that put formatRelativeTime beside a formatDateTime title (use RelativeTime)",
        files: (file) => isSource(file) && file.startsWith("src/web/") && !file.endsWith("/relative-time.tsx"),
        counts: ({ text }) => HAND_MADE_RELATIVE_TIME.test(text),
        allowed: 0,
    },
    intlOutsideFormat: {
        label: "files formatting dates or numbers with Intl or toLocale*String outside src/shared/format",
        files: isSource,
        counts: ({ file, text }) => !file.startsWith("src/shared/format/") && INTL_FORMATTING.test(text),
    },
};

/** Counts each metric over the files it reads. */
export function countMetrics(files) {
    return Object.fromEntries(
        Object.entries(METRICS).map(([name, metric]) => [
            name,
            files
                .filter(({ file }) => metric.files(file))
                .reduce((total, entry) => total + Number(metric.counts(entry)), 0),
        ]),
    );
}

/** Every count that rose above the base's, or above the count its metric allows: a count may only fall. */
export function compareWithBase(counts, base) {
    return Object.entries(METRICS).flatMap(([name, { label, allowed }]) => {
        if (allowed !== undefined && counts[name] > allowed)
            return [`${label} is ${counts[name]}, above ${allowed} allowed.`];
        return counts[name] > base[name] ? [`${label} rose to ${counts[name]}, above ${base[name]} at the base.`] : [];
    });
}

const SOURCE_FOLDERS = ["src", "e2e", "agent", "backup-runner"];
const isRead = (file) => SCRIPT.test(file) || isGoTest(file);
const git = (repository, args, input) =>
    execFileSync("git", args, { cwd: repository, input, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "ignore"] });

/** The tracked files of the checkout, as they are on disk. */
function readSources(repository) {
    return git(repository, ["ls-files", "-z", "--", ...SOURCE_FOLDERS])
        .toString("utf8")
        .split("\0")
        .filter(isRead)
        .map((file) => ({ file, text: readFileSync(path.join(repository, file), "utf8") }));
}

/** The files of commit `ref`, read in one `git cat-file --batch`. */
function readSourcesAt(repository, ref) {
    const files = git(repository, ["ls-tree", "-r", "-z", "--name-only", ref, "--", ...SOURCE_FOLDERS])
        .toString("utf8")
        .split("\0")
        .filter(isRead);
    const output = git(repository, ["cat-file", "--batch"], files.map((file) => `${ref}:${file}\n`).join(""));
    let offset = 0;
    return files.map((file) => {
        const header = output.indexOf(10, offset);
        const size = Number(output.toString("utf8", offset, header).split(" ")[2]);
        const text = output.toString("utf8", header + 1, header + 1 + size);
        offset = header + 1 + size + 1;
        return { file, text };
    });
}

/**
 * The ratchet over the Git checkout at `repository`, printing what it finds; returns the exit code. It compares with
 * the commit where the checkout left `--base REF` (origin/main by default), so a branch behind main is held to
 * what it started from, and a pull request's base in CI.
 */
export function run(repository, args) {
    const ref = args.includes("--base") ? args[args.indexOf("--base") + 1] : "origin/main";
    const base = git(repository, ["merge-base", "HEAD", ref]).toString("utf8").trim();
    const counts = countMetrics(readSources(repository));
    const problems = compareWithBase(counts, countMetrics(readSourcesAt(repository, base)));
    for (const problem of problems) console.error(problem);
    if (problems.length) return 1;
    console.log(`Ratchet holds against ${base.slice(0, 12)}: ${JSON.stringify(counts)}`);
    return 0;
}

if (import.meta.main) {
    process.exitCode = run(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), process.argv.slice(2));
}

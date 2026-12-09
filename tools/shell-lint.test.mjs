/**
 * Shell lint for the two mistakes that pass on the Mac and fail on the CI VMs, over every shell script under tools/,
 * deploy/ and infra/ and every `run:` block of the workflows:
 * - `sort`, `comm` and `join` follow the locale, which orders lines differently on the Mac and on the VMs, so each
 *   runs with `LC_ALL=C` on its command or exported by the script;
 * - under `set -o pipefail` (and in a workflow step with `shell: bash`, which GitHub runs with `-eo pipefail`),
 *   `cmd | grep -q` fails on a match: grep exits at the first match and the writer dies of SIGPIPE. Capture the
 *   output first, or send grep's output to /dev/null instead of -q.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(import.meta.dirname, "..");

const PIPEFAIL = /^\s*set\s+-\w*o\s+pipefail\b/m;
const EXPORTED_C_LOCALE = /^\s*export\s+LC_ALL=C\b/m;
/** `sort`, `comm` or `join` where a command starts, with the variable assignments before it. */
const LOCALE_COMMAND = /(?:^|[|;&(]|\$\(|\b(?:then|do|else)\s)\s*((?:\w+=\S*\s+)*)(sort|comm|join)(?=\s|$)/g;
const QUIET_GREP_IN_PIPE = /\|\s*grep\s+(?:-[\w-]+\s+)*(?:-[a-zA-Z]*q[a-zA-Z]*|--quiet|--silent)\b/;

/** The script's lines with continuations joined, numbered as in the file, without comments. */
function logicalLines(text) {
    const lines = [];
    let pending;
    text.split("\n").forEach((line, index) => {
        pending = pending ? { ...pending, text: `${pending.text} ${line.trim()}` } : { line: index + 1, text: line };
        if (line.endsWith("\\")) return;
        if (!pending.text.trim().startsWith("#")) lines.push(pending);
        pending = undefined;
    });
    return lines;
}

/** Every problem of one script: `{ name, text, pipefail }`, pipefail meaning its shell starts with it on. */
function lintScript({ name, text, pipefail = false }) {
    const withPipefail = pipefail || PIPEFAIL.test(text);
    const cLocale = EXPORTED_C_LOCALE.test(text);
    return logicalLines(text).flatMap(({ line, text: command }) => {
        const problems = [];
        if (!cLocale) {
            for (const [, assignments, program] of command.matchAll(LOCALE_COMMAND)) {
                if (!/\bLC_ALL=C\b/.test(assignments)) {
                    problems.push(`${name}:${line}: ${program} without LC_ALL=C orders by the locale`);
                }
            }
        }
        if (withPipefail && QUIET_GREP_IN_PIPE.test(command)) {
            problems.push(`${name}:${line}: a pipe into grep -q fails on a match under pipefail (SIGPIPE)`);
        }
        return problems;
    });
}

function shellScripts() {
    return execFileSync("git", ["ls-files", "-z", "--", "tools", "deploy", "infra"], { cwd: ROOT, encoding: "utf8" })
        .split("\0")
        .filter((file) => file.endsWith(".sh"))
        .map((file) => ({ name: file, text: readFileSync(path.join(ROOT, file), "utf8") }));
}

/** The run blocks of a workflow; GitHub runs `shell: bash` as `bash -eo pipefail`, its default shell without it. */
function workflowScripts(name, workflow) {
    const shellOf = (job, step) => step.shell ?? job.defaults?.run?.shell ?? workflow.defaults?.run?.shell;
    return Object.entries(workflow.jobs ?? {}).flatMap(([jobName, job]) =>
        (job.steps ?? [])
            .filter((step) => typeof step.run === "string")
            .map((step, index) => ({
                name: `${name} ${jobName} step ${step.name ?? index + 1}`,
                text: step.run,
                pipefail: shellOf(job, step) === "bash",
            })),
    );
}

function workflows() {
    return execFileSync("git", ["ls-files", "-z", "--", ".github/workflows"], { cwd: ROOT, encoding: "utf8" })
        .split("\0")
        .filter((file) => /\.ya?ml$/.test(file))
        .flatMap((file) => workflowScripts(file, parse(readFileSync(path.join(ROOT, file), "utf8"))));
}

describe("shell lint", () => {
    it("finds no locale-dependent sort and no grep -q under pipefail in the scripts and workflows", () => {
        expect([...shellScripts(), ...workflows()].flatMap(lintScript)).toEqual([]);
    });

    it("fails sort, comm and join without LC_ALL=C, unless the script exports it", () => {
        const text = [
            "#!/usr/bin/env bash",
            "# sort is mentioned here only",
            "files=$(git diff --name-only | sort -u)",
            '[ -n "$(comm -12 <(LC_ALL=C sort a) b)" ]',
            "printf '%s\\n' \"$x\" | LC_ALL=C sort",
            "jq -r 'sort_by(.name) | .[].name' --sort-keys",
            "TZ=UTC join a \\",
            "  b",
        ].join("\n");
        expect(lintScript({ name: "a.sh", text })).toEqual([
            "a.sh:3: sort without LC_ALL=C orders by the locale",
            "a.sh:4: comm without LC_ALL=C orders by the locale",
            "a.sh:7: join without LC_ALL=C orders by the locale",
        ]);
        expect(lintScript({ name: "a.sh", text: `set -eu\nexport LC_ALL=C\n${text}` })).toEqual([]);
    });

    it("fails a pipe into grep -q under pipefail, set by the script or by the workflow's bash shell", () => {
        const text = "curl -fsS http://127.0.0.1/health | grep -q '\"ok\"'\nid -nG | grep -qw docker\n";
        expect(lintScript({ name: "b.sh", text })).toEqual([]);
        expect(lintScript({ name: "b.sh", text: `set -euo pipefail\n${text}` })).toEqual([
            "b.sh:2: a pipe into grep -q fails on a match under pipefail (SIGPIPE)",
            "b.sh:3: a pipe into grep -q fails on a match under pipefail (SIGPIPE)",
        ]);
        expect(
            lintScript({
                name: "c.sh",
                text: 'set -o pipefail\nout=$(curl -fsS x); grep -q ok <<<"$out"\ncurl x | grep ok >/dev/null\n',
            }),
        ).toEqual([]);
        const workflow = {
            jobs: {
                check: {
                    steps: [
                        { name: "default shell", run: "docker ps | grep -q web" },
                        { name: "bash", shell: "bash", run: "docker ps | grep -q web" },
                    ],
                },
            },
        };
        expect(workflowScripts("w.yml", workflow).flatMap(lintScript)).toEqual([
            "w.yml check step bash:1: a pipe into grep -q fails on a match under pipefail (SIGPIPE)",
        ]);
    });
});

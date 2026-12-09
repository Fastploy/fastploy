#!/usr/bin/env node
/**
 * Claude Code hooks (.claude/settings.json). Each reads the hook's JSON on stdin and, to feed a finding back to the
 * agent, writes it to stderr and exits with code 2 (https://code.claude.com/docs/en/hooks).
 *
 * - `format` (PostToolUse on Edit and Write): `biome check --write` on the edited file, about a second. Errors Biome
 *   cannot fix go back to the agent.
 * - `stop` (Stop): for the files changed since HEAD, the typecheck, Oxlint's type-aware rules, and the unit, DOM and
 *   tools tests related to them. Type errors in the changed files come first. A finding keeps the agent working once:
 *   when it stops again while already continuing for this hook (`stop_hook_active`), the hook lets it stop, so a
 *   failure it cannot fix never traps it.
 *
 * Both run in the checkout that holds the work: the edited file's, or the session directory's for `stop`, with that
 * checkout's own tools, so a Git worktree under `.claude/worktrees/` is checked with its own config and
 * `node_modules`. Only this project's checkouts count, the ones sharing its Git repository: a file in any other
 * repository, such as one downloaded to look at, is left alone, since checking it would run that repository's code.
 *
 * A check whose tool is not installed, as before `yarn install`, is skipped rather than reported.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const BIOME_FILES = /\.(?:[cm]?[jt]sx?|jsonc?|css)$/;
const CODE_FILES = /\.(?:[cm]?[jt]sx?)$/;
const OUTPUT_LINES = 60;

const execFileAsync = promisify(execFile);

/**
 * Runs a command and returns its exit code and combined output, never throwing for a non-zero exit. A command that is
 * not installed counts as passing, marked `missing`.
 */
export async function runCommand(command, args, cwd) {
    try {
        const { stdout, stderr } = await execFileAsync(command, args, { cwd, maxBuffer: 64 * 1024 * 1024 });
        return { code: 0, output: `${stdout}${stderr}` };
    } catch (error) {
        if (error.code === "ENOENT") return { code: 0, output: "", missing: true };
        return {
            code: typeof error.code === "number" ? error.code : 1,
            output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
        };
    }
}

/** The last lines of a command's output, enough to act on without flooding the agent's context. */
export function tail(output, lines = OUTPUT_LINES) {
    const all = output.trimEnd().split("\n");
    return all.length > lines
        ? [`... ${all.length - lines} earlier lines omitted`, ...all.slice(-lines)].join("\n")
        : all.join("\n");
}

/** The top of the Git checkout that holds `directory` and the repository it shares with its worktrees. */
async function checkout(directory) {
    if (!existsSync(directory)) return undefined;
    const result = await runCommand(
        "git",
        ["-C", directory, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
        directory,
    );
    const [root, repository] = result.output.trim().split("\n");
    if (result.code !== 0 || result.missing || !root || !repository) return undefined;
    return { root, repository: realpathSync(repository) };
}

/**
 * The checkout that holds `directory` when it is the project's own or one of its worktrees, which share its Git
 * repository; undefined for a checkout of any other repository, whose tools must never run.
 */
export async function projectRoot(directory, projectDirectory) {
    const [project, found] = await Promise.all([checkout(projectDirectory), checkout(directory)]);
    return project && found?.repository === project.repository ? found.root : undefined;
}

/** The project's own tools: a worktree runs the Biome, Oxlint and Vitest it installed, against its own config. */
export function projectBinaries(root) {
    const bin = (name) => path.join(root, "node_modules/.bin", name);
    return { biome: bin("biome"), oxlint: bin("oxlint"), vitest: bin("vitest"), yarn: "yarn" };
}

/** The file an Edit or Write touched, relative to the project, when Biome checks that kind of file. */
export function editedFile(input, projectDirectory) {
    const file = input?.tool_input?.file_path;
    if (typeof file !== "string" || !BIOME_FILES.test(file)) return undefined;
    const relative = path.relative(projectDirectory, path.resolve(projectDirectory, file));
    return relative.startsWith("..") ? undefined : relative;
}

/** Files changed or added since HEAD that still exist, from `git status --porcelain -z`. */
export function changedFiles(porcelain) {
    const entries = porcelain.split("\0").filter(Boolean);
    const files = [];
    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        const status = entry.slice(0, 2);
        if (status.includes("D")) continue;
        files.push(entry.slice(3));
        // A rename lists its old path next; it no longer exists.
        if (status.includes("R") || status.includes("C")) index++;
    }
    return files;
}

/** Type errors in the changed files, then the others, which the change may have caused or found already there. */
function typecheckFeedback(output, changed) {
    const errors = output.split("\n").filter((line) => /\(\d+,\d+\): error TS\d+/.test(line));
    if (!errors.length) return `The typecheck failed:\n${tail(output)}`;
    const inChanged = (line) => changed.some((file) => line.startsWith(`${file}(`));
    const own = errors.filter(inChanged);
    const others = errors.filter((line) => !inChanged(line));
    const sections = [];
    if (own.length) sections.push(`The typecheck failed in the files you changed:\n${tail(own.join("\n"))}`);
    if (others.length) {
        const heading = own.length
            ? "And in files you did not change, which your change may have broken:"
            : "The typecheck failed in files you did not change, which your change may have broken:";
        sections.push(`${heading}\n${tail(others.join("\n"))}`);
    }
    return sections.join("\n\n");
}

/** What the Stop hook reports for the changed files: type errors, failing related tests, and Oxlint findings. */
export function stopFeedback({ typecheck, oxlint, tests }, changed) {
    const sections = [];
    if (typecheck.code !== 0) sections.push(typecheckFeedback(typecheck.output, changed));
    if (tests.code !== 0) sections.push(`Tests related to your changes failed:\n${tail(tests.output)}`);
    if (oxlint.code !== 0 || /\S/.test(oxlint.output)) {
        sections.push(
            `Oxlint's type-aware rules report these in the files you changed; fix them:\n${tail(oxlint.output)}`,
        );
    }
    return sections.join("\n\n");
}

export async function format(input, claudeProjectDirectory, binariesFor = projectBinaries) {
    const target = input?.tool_input?.file_path;
    if (typeof target !== "string") return 0;
    const absolute = path.resolve(claudeProjectDirectory, target);
    if (!existsSync(absolute)) return 0;
    // Git reports the checkout by its real path, as macOS's /private/var for /var.
    const real = realpathSync(absolute);
    const projectDirectory = await projectRoot(path.dirname(real), claudeProjectDirectory);
    const file = projectDirectory && editedFile({ tool_input: { file_path: real } }, projectDirectory);
    if (!file) return 0;
    const binaries = binariesFor(projectDirectory);
    const result = await runCommand(
        binaries.biome,
        ["check", "--write", "--diagnostic-level=error", "--no-errors-on-unmatched", file],
        projectDirectory,
    );
    if (result.code === 0 || result.missing) return 0;
    process.stderr.write(`Biome found errors it cannot fix in ${file}:\n${tail(result.output)}\n`);
    return 2;
}

export async function stop(input, claudeProjectDirectory, binariesFor = projectBinaries) {
    if (input?.stop_hook_active === true) return 0;
    const sessionDirectory = typeof input?.cwd === "string" ? input.cwd : claudeProjectDirectory;
    const projectDirectory = await projectRoot(sessionDirectory, claudeProjectDirectory);
    if (!projectDirectory) return 0;
    const binaries = binariesFor(projectDirectory);
    const status = await runCommand("git", ["status", "--porcelain", "-z", "--untracked-files=all"], projectDirectory);
    const code = changedFiles(status.output).filter((file) => CODE_FILES.test(file));
    if (!code.length) return 0;
    const [typecheck, oxlint] = await Promise.all([
        runCommand(binaries.yarn, ["typecheck"], projectDirectory),
        runCommand(binaries.oxlint, ["--format", "unix", ...code], projectDirectory),
    ]);
    const tests = await runCommand(
        binaries.vitest,
        [
            "related",
            "--run",
            "--passWithNoTests",
            "--project",
            "unit",
            "--project",
            "dom",
            "--project",
            "tools",
            ...code,
        ],
        projectDirectory,
    );
    const feedback = stopFeedback({ typecheck, oxlint, tests }, code);
    if (!feedback) return 0;
    process.stderr.write(`${feedback}\n`);
    return 2;
}

async function readInput() {
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    return text.trim() ? JSON.parse(text) : {};
}

if (import.meta.main) {
    const claudeProjectDirectory = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
    const hooks = { format, stop };
    const hook = hooks[process.argv[2]];
    if (!hook) throw new Error("Usage: node tools/agent-hooks.mjs format|stop");
    process.exitCode = await hook(await readInput(), claudeProjectDirectory);
}

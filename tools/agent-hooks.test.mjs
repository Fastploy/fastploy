import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    changedFiles,
    editedFile,
    format,
    projectBinaries,
    projectRoot,
    runCommand,
    stop,
    stopFeedback,
    tail,
} from "./agent-hooks.mjs";

const passed = { code: 0, output: "" };

describe("agent hook helpers", () => {
    it("formats only project files Biome checks", () => {
        const project = "/work/fastploy";
        expect(editedFile({ tool_input: { file_path: "/work/fastploy/src/web/pages/page.tsx" } }, project)).toBe(
            "src/web/pages/page.tsx",
        );
        expect(editedFile({ tool_input: { file_path: "tools/release.mjs" } }, project)).toBe("tools/release.mjs");
        expect(editedFile({ tool_input: { file_path: "/work/fastploy/docs/README.md" } }, project)).toBeUndefined();
        expect(editedFile({ tool_input: { file_path: "/elsewhere/file.ts" } }, project)).toBeUndefined();
        expect(editedFile({}, project)).toBeUndefined();
    });

    it("lists changed and new files, without deleted ones or the old path of a rename", () => {
        const porcelain = [
            " M src/a.ts",
            "?? tools/new.mjs",
            " D src/gone.ts",
            "R  src/renamed.ts",
            "src/old.ts",
            "A  b.tsx",
        ].join("\0");
        expect(changedFiles(`${porcelain}\0`)).toEqual(["src/a.ts", "tools/new.mjs", "src/renamed.ts", "b.tsx"]);
    });

    it("keeps the end of long output", () => {
        expect(tail("a\nb\nc\n", 2)).toBe("... 1 earlier lines omitted\nb\nc");
        expect(tail("a\nb", 5)).toBe("a\nb");
    });

    it("reports type errors in the changed files first, and failing tests and Oxlint findings", () => {
        const oxlint = { code: 0, output: "src/a.ts:1:1: Promises must be awaited [Warning]" };
        expect(stopFeedback({ typecheck: passed, oxlint: passed, tests: passed }, ["src/a.ts"])).toBe("");
        expect(stopFeedback({ typecheck: passed, oxlint, tests: passed }, ["src/a.ts"])).toContain(
            "Promises must be awaited",
        );
        const typecheck = {
            code: 2,
            output: [
                "src/other.ts(3,1): error TS2554: Expected 1 arguments, but got 0.",
                "src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
            ].join("\n"),
        };
        const failing = stopFeedback({ typecheck, oxlint: passed, tests: passed }, ["src/a.ts"]);
        expect(failing).toBe(
            [
                "The typecheck failed in the files you changed:",
                "src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
                "",
                "And in files you did not change, which your change may have broken:",
                "src/other.ts(3,1): error TS2554: Expected 1 arguments, but got 0.",
            ].join("\n"),
        );
        expect(stopFeedback({ typecheck: passed, oxlint: passed, tests: { code: 1, output: "1 failed" } }, [])).toBe(
            "Tests related to your changes failed:\n1 failed",
        );
    });

    it("reports a command's exit code and output instead of throwing", async () => {
        const script = (code) => `process.stdout.write("out"); process.stderr.write("err"); process.exit(${code})`;
        expect(await runCommand(process.execPath, ["-e", script(3)], os.tmpdir())).toEqual({
            code: 3,
            output: "outerr",
        });
        expect(await runCommand(process.execPath, ["-e", script(0)], os.tmpdir())).toEqual({
            code: 0,
            output: "outerr",
        });
        expect(await runCommand(path.join(os.tmpdir(), "no-such-binary"), [], os.tmpdir())).toEqual({
            code: 0,
            output: "",
            missing: true,
        });
    });
});

const directories = [];
afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

/** A project with stand-ins for Biome, Oxlint, Vitest and Yarn that log their arguments and fail on request. */
async function project(failing = []) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-agent-hooks-test-"));
    directories.push(directory);
    const root = path.join(directory, "project");
    await fs.mkdir(root);
    const binaries = {};
    for (const name of ["biome", "oxlint", "vitest", "yarn"]) {
        const file = path.join(directory, `fake-${name}.mjs`);
        const fails = failing.includes(name);
        const log = JSON.stringify(path.join(directory, "calls.log"));
        await fs.writeFile(
            file,
            [
                "#!/usr/bin/env node",
                'import { appendFileSync } from "node:fs";',
                `appendFileSync(${log}, \`${name} \${process.argv.slice(2).join(" ")}\\n\`);`,
                `if (${fails}) {`,
                `    console.log("${name} failed");`,
                "    process.exit(1);",
                "}",
                "",
            ].join("\n"),
            { mode: 0o755 },
        );
        binaries[name] = file;
    }
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const calls = async () =>
        (await fs.readFile(path.join(directory, "calls.log"), "utf8").catch(() => "")).trim().split("\n");
    // The projects the hooks chose to take their tools from.
    const roots = [];
    const binariesFor = (projectDirectory) => {
        roots.push(projectDirectory);
        return binaries;
    };
    return { root, binaries: binariesFor, calls, roots };
}

/** A Git worktree of the project, where Claude Code keeps them. */
async function worktreeOf(main) {
    const git = (...args) =>
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]);
    git("-C", main.root, "commit", "--quiet", "--allow-empty", "-m", "Start");
    const root = path.join(main.root, ".claude", "worktrees", "agent-1");
    git("-C", main.root, "worktree", "add", "--quiet", root);
    return fs.realpath(root);
}

/** A checkout of some other repository, as one downloaded to read, with a file the agent edited. */
async function unrelatedRepository() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-agent-hooks-other-"));
    directories.push(root);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n");
    return fs.realpath(root);
}

describe("agent hooks", () => {
    it("formats the edited file and feeds back errors Biome cannot fix", async () => {
        const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const clean = await project();
        await fs.writeFile(path.join(clean.root, "a.ts"), "export const a = 1;\n");
        const input = (root) => ({ tool_input: { file_path: path.join(root, "a.ts") } });
        expect(await format(input(clean.root), clean.root, clean.binaries)).toBe(0);
        expect(await clean.calls()).toEqual([
            "biome check --write --diagnostic-level=error --no-errors-on-unmatched a.ts",
        ]);

        const broken = await project(["biome"]);
        await fs.writeFile(path.join(broken.root, "a.ts"), "export const a = 1;\n");
        expect(await format(input(broken.root), broken.root, broken.binaries)).toBe(2);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Biome found errors it cannot fix in a.ts"));
    });

    it("checks nothing when no code changed, and blocks a stop when the typecheck fails", async () => {
        const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const quiet = await project(["yarn"]);
        await fs.writeFile(path.join(quiet.root, "notes.md"), "# Notes\n");
        expect(await stop({}, quiet.root, quiet.binaries)).toBe(0);
        expect(await quiet.calls()).toEqual([""]);

        const failing = await project(["yarn"]);
        await fs.writeFile(path.join(failing.root, "a.ts"), "export const a = 1;\n");
        expect(await stop({ stop_hook_active: false }, failing.root, failing.binaries)).toBe(2);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining("The typecheck failed"));
        expect((await failing.calls()).sort()).toEqual([
            "oxlint --format unix a.ts",
            "vitest related --run --passWithNoTests --project unit --project dom --project tools a.ts",
            "yarn typecheck",
        ]);

        const green = await project();
        await fs.writeFile(path.join(green.root, "a.ts"), "export const a = 1;\n");
        expect(await stop({}, green.root, green.binaries)).toBe(0);
    });

    it("lets the agent stop once it already continued for this hook, so a failure it cannot fix never traps it", async () => {
        vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const failing = await project(["yarn", "vitest"]);
        await fs.writeFile(path.join(failing.root, "a.ts"), "export const a = 1;\n");
        expect(await stop({ stop_hook_active: true }, failing.root, failing.binaries)).toBe(0);
        expect(await failing.calls()).toEqual([""]);
    });

    it("skips checks whose tools are not installed instead of blocking every edit and stop", async () => {
        vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const fresh = await project();
        await fs.writeFile(path.join(fresh.root, "a.ts"), "export const a = 1;\n");
        const missing = path.join(fresh.root, "node_modules/.bin/missing");
        const binaries = () => ({ biome: missing, oxlint: missing, vitest: missing, yarn: missing });
        expect(await format({ tool_input: { file_path: path.join(fresh.root, "a.ts") } }, fresh.root, binaries)).toBe(
            0,
        );
        expect(await stop({}, fresh.root, binaries)).toBe(0);
    });

    it("checks an edit inside a worktree with the worktree's own tools, from its own root", async () => {
        const main = await project();
        const worktree = await worktreeOf(main);
        await fs.writeFile(path.join(worktree, "a.ts"), "export const a = 1;\n");

        const input = { tool_input: { file_path: path.join(worktree, "a.ts") } };
        expect(await format(input, main.root, main.binaries)).toBe(0);

        expect(main.roots).toEqual([worktree]);
        expect(await main.calls()).toEqual([
            "biome check --write --diagnostic-level=error --no-errors-on-unmatched a.ts",
        ]);
    });

    it("stops a session in a worktree with the worktree's tools and only the worktree's changes", async () => {
        vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const main = await project(["yarn"]);
        await fs.writeFile(path.join(main.root, "main.ts"), "export const main = 1;\n");
        const worktree = await worktreeOf(main);
        await fs.writeFile(path.join(worktree, "a.ts"), "export const a = 1;\n");

        expect(await stop({ cwd: worktree }, main.root, main.binaries)).toBe(2);

        expect(main.roots).toEqual([worktree]);
        expect(await main.calls()).toContain("oxlint --format unix a.ts");
    });
});

describe("project root", () => {
    it("is the project's checkout or worktree that holds the directory, and nothing else", async () => {
        const main = await project();
        const worktree = await worktreeOf(main);
        await fs.mkdir(path.join(worktree, "src"));
        const other = await unrelatedRepository();
        const outside = await fs.mkdtemp(path.join(os.tmpdir(), "fastploy-agent-hooks-outside-"));
        directories.push(outside);

        expect(await projectRoot(path.join(worktree, "src"), main.root)).toBe(worktree);
        expect(await projectRoot(main.root, main.root)).toBe(await fs.realpath(main.root));
        expect(await projectRoot(main.root, worktree)).toBe(await fs.realpath(main.root));
        expect(await projectRoot(other, main.root)).toBeUndefined();
        expect(await projectRoot(outside, main.root)).toBeUndefined();
        expect(await projectRoot(path.join(outside, "missing"), main.root)).toBeUndefined();
        expect(await projectRoot(main.root, outside)).toBeUndefined();
    });

    it("runs nothing for a file or a session in another repository, whose tools are its own code", async () => {
        const main = await project();
        const other = await unrelatedRepository();

        expect(await format({ tool_input: { file_path: path.join(other, "a.ts") } }, main.root, main.binaries)).toBe(0);
        expect(await stop({ cwd: other }, main.root, main.binaries)).toBe(0);

        expect(main.roots).toEqual([]);
        expect(await main.calls()).toEqual([""]);
    });

    it("takes the tools from the project's own node_modules", () => {
        expect(projectBinaries("/work/wt")).toEqual({
            biome: "/work/wt/node_modules/.bin/biome",
            oxlint: "/work/wt/node_modules/.bin/oxlint",
            vitest: "/work/wt/node_modules/.bin/vitest",
            yarn: "yarn",
        });
    });
});

import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changedSince } from "./ci-changes.mjs";
import {
    EVERY_SUITE,
    keepingEnvironment,
    outputLines,
    PROCESS_ROOTS,
    parseCommand,
    RUNTIME_INPUTS,
    SCHEMA,
    selectTests,
    summaryLines,
    withRuntimeInputs,
} from "./test-selection.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SERVER_PROCESSES = "src/__tests__/integration/server/workers/server-processes.integration.spec.ts";
const A_INTEGRATION = "src/__tests__/integration/a.integration.spec.ts";

/** A graph of three specs: one imports a.ts, one also imports the helper h.ts, one starts a process that loads w.ts. */
function fakeGraph() {
    const imports = {
        "src/a.unit.spec.ts": ["src/a.ts"],
        [A_INTEGRATION]: ["src/a.ts", "src/__tests__/h.ts"],
        [SERVER_PROCESSES]: [],
    };
    const projects = {
        "src/a.unit.spec.ts": "unit",
        [A_INTEGRATION]: "integration",
        [SERVER_PROCESSES]: "integration",
    };
    const calls = [];
    return {
        calls,
        async specs(names, files) {
            calls.push({ projects: names, files });
            return Object.entries(projects)
                .filter(([, project]) => names.includes(project))
                .map(([file, project]) => ({
                    project,
                    file,
                    affected: [file, ...imports[file]].some((module) => files.includes(module)),
                }));
        },
        async roots(roots, files) {
            return new Set(roots.filter(() => files.includes("src/w-import.ts")));
        },
    };
}

describe("test selection rules", () => {
    it("runs every suite whole for what every spec loads without importing it", async () => {
        for (const file of [
            "package.json",
            "yarn.lock",
            ".yarnrc.yml",
            ".yarn/patches/docker-modem-npm-5.0.7-b8fb5edc71.patch",
            ".nvmrc",
            "vitest.config.mts",
            "tsconfig.json",
            "prisma.config.ts",
            "setup/server-bundle/bundle.base.json",
            "Dockerfile",
            "infra/app-postgres/18/Dockerfile",
            "tools/test-selection.mjs",
            "tools/api-areas.mjs",
        ]) {
            expect(EVERY_SUITE.test(file), file).toBe(true);
        }
        for (const file of [
            "src/server/apps/app.service.ts",
            "docs/cli.md",
            "infra/postgres/init.sql",
            "e2e/x.ts",
            "prisma/schema.prisma",
            "prisma/migrations/20261124120000_member_role/migration.sql",
        ]) {
            expect(EVERY_SUITE.test(file), file).toBe(false);
        }
        const graph = fakeGraph();
        expect(await selectTests({ suites: ["unit", "integration"], changed: ["yarn.lock"] }, graph)).toEqual({
            unit: { files: "all" },
            integration: { files: "all" },
        });
        expect(await selectTests({ suites: ["integration"], changed: [], all: true }, graph)).toEqual({
            integration: { files: "all" },
        });
        expect(graph.calls).toEqual([]);
    });

    it("runs every suite for a schema or migration change", async () => {
        for (const file of ["prisma/schema.prisma", "prisma/migrations/20261124120000_member_role/migration.sql"]) {
            expect(SCHEMA.test(file), file).toBe(true);
        }
        expect(SCHEMA.test("prisma.config.ts")).toBe(false);
        const suites = ["unit", "integration"];
        const graph = fakeGraph();
        expect(await selectTests({ suites, changed: ["prisma/migrations/x/migration.sql"] }, graph)).toEqual({
            unit: { files: "all" },
            integration: { files: "all" },
        });
        expect(graph.calls).toEqual([]);
    });

    it("runs an integration suite whole when one of its specs loads a changed helper, and the unit suite by imports", async () => {
        const graph = fakeGraph();
        const selection = await selectTests(
            { suites: ["unit", "integration"], changed: ["src/__tests__/h.ts"] },
            graph,
        );
        expect(selection).toEqual({
            unit: { files: [], total: 1 },
            integration: { files: "all" },
        });
        // A changed spec under src/__tests__ is no helper: only that spec runs.
        const spec = await selectTests({ suites: ["integration"], changed: [A_INTEGRATION] }, fakeGraph());
        expect(spec).toEqual({
            integration: { files: [A_INTEGRATION], total: 2 },
        });
    });

    it("selects the specs a change reaches, and those whose other process loads it", async () => {
        const graph = fakeGraph();
        expect(
            await selectTests({ suites: ["unit", "integration"], changed: ["src/a.ts", "src/w-import.ts"] }, graph),
        ).toEqual({
            unit: { files: ["src/a.unit.spec.ts"], total: 1 },
            integration: { files: [A_INTEGRATION, SERVER_PROCESSES], total: 2 },
        });
    });

    it("counts a changed file a module reads from disk as a change to that module", () => {
        expect(withRuntimeInputs(["agent/internal/agentrun/agentrun.go", "src/a.ts"])).toEqual([
            "agent/internal/agentrun/agentrun.go",
            "src/a.ts",
            "src/__tests__/agent-protocol.utils.ts",
            "src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts",
            "src/server/compute/agent-session.utils.unit.spec.ts",
        ]);
        expect(withRuntimeInputs(["public/docs/cli-reference.md"])).toContain("src/cli/reference.unit.spec.ts");
        expect(withRuntimeInputs(["docs/cli.md"])).toEqual(["docs/cli.md"]);
    });

    it("names only modules and specs that exist", () => {
        const named = [...RUNTIME_INPUTS.flatMap(({ modules }) => modules), ...Object.entries(PROCESS_ROOTS).flat(2)];
        expect(named.filter((file) => !existsSync(path.join(ROOT, file)))).toEqual([]);
    });
});

describe("test selection output", () => {
    it("writes each suite's files as JSON", () => {
        expect(outputLines({ unit: { files: ["a.unit.spec.ts"] }, integration: { files: [] } })).toEqual([
            'unit=["a.unit.spec.ts"]',
            "integration=[]",
        ]);
        expect(outputLines({ integration: { files: "all" } })).toEqual(['integration="all"']);
    });

    it("summarizes each suite for the job summary", () => {
        expect(summaryLines({ unit: { files: "all" }, integration: { files: ["a.spec.ts"], total: 16 } })).toEqual([
            "- unit: every spec",
            "- integration: 1 of 16 spec files\n  - `a.spec.ts`",
        ]);
    });

    it("reads the suites, the changed files and --all from the command line", () => {
        const since = (base) => [`changed-since-${base}`];
        expect(parseCommand(["--base", "abc", "--changed", "x.ts", "unit", "integration"], since)).toEqual({
            suites: ["unit", "integration"],
            changed: ["changed-since-abc", "x.ts"],
            all: false,
        });
        expect(parseCommand(["--all", "integration"], since)).toEqual({
            suites: ["integration"],
            changed: [],
            all: true,
        });
        expect(() => parseCommand([], since)).toThrow("Name the suites to select, of unit, integration.");
        expect(() => parseCommand(["e2e"], since)).toThrow("Name the suites to select");
    });
});

const directories = [];
afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("changed files", () => {
    it("lists what the commits since the base add, change, delete and rename, and not what is uncommitted", async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "test-selection-"));
        directories.push(directory);
        const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" });
        const commit = (message) =>
            git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", message);
        git("init", "-q");
        for (const file of ["kept.ts", "changed.ts", "deleted.ts", "moved.ts"]) {
            await fs.writeFile(path.join(directory, file), `export const name = "${file}";\n`);
        }
        git("add", ".");
        commit("base");
        const base = git("rev-parse", "HEAD").trim();
        await fs.writeFile(path.join(directory, "changed.ts"), "export const name = 2;\n");
        await fs.writeFile(path.join(directory, "added.ts"), "export const name = 3;\n");
        git("rm", "-q", "deleted.ts");
        git("mv", "moved.ts", "renamed.ts");
        git("add", ".");
        commit("change");
        await fs.writeFile(path.join(directory, "cache.ts"), "uncommitted\n");
        await fs.writeFile(path.join(directory, "kept.ts"), "uncommitted\n");
        expect(changedSince(base, directory).sort()).toEqual([
            "added.ts",
            "changed.ts",
            "deleted.ts",
            "moved.ts",
            "renamed.ts",
        ]);
    });
});

/** The test files and modules that find repository files at runtime, or start another program that may load them. */
const LOCATES = /process\.cwd\(\)|import\.meta\.(dirname|url)|__dirname/;
const STARTS_PROGRAM =
    /\b(spawn|spawnSync|execFile|execFileSync|execFileAsync|fork)\(\s*(process\.execPath|"go"|"node")/;
const isTest = (file) => /\.spec\.tsx?$/.test(file) || file.startsWith("src/__tests__/");

/**
 * Files that find repository files or start a program, but read nothing a selection must follow: what they read, if
 * anything, already runs every suite.
 */
const NO_RUNTIME_INPUTS = {
    "src/__tests__/integration/server/signals/worker-signals.integration.spec.ts": { why: "starts Node with a script" },
    "src/__tests__/integration/server/signals/cache-tags.integration.spec.ts": { why: "starts Node with a script" },
    "src/__tests__/integration/server/auth/member-role.integration.spec.ts": {
        reads: "prisma/migrations/20261124120000_member_role/migration.sql",
    },
    "src/__tests__/postgres-global-setup.ts": { reads: "prisma/migrations/20261124120000_member_role/migration.sql" },
    "src/server/utils/path.utils.unit.spec.ts": { why: "expects paths under the working directory and reads none" },
    "src/main.ts": { why: "starts the Agent gateway binary from the working directory" },
    "src/cli/main.ts": { why: "finds the directory of the bundled CLI, outside the repository" },
    "src/server/platform/upstream-dependencies.ts": { reads: "infra/postgres/Dockerfile" },
    "src/worker/jobs/control-plane-health.service.ts": { reads: "package.json" },
    "src/__tests__/agent-release-test.utils.ts": { reads: "setup/server-bundle/bundle.base.json" },
};

describe("runtime inputs", () => {
    const sources = globSync("src/**/*.{ts,tsx,mts}", { cwd: ROOT, exclude: ["src/generated/**"] }).map((file) => ({
        file,
        text: readFileSync(path.join(ROOT, file), "utf8"),
    }));
    const declared = new Set([
        ...RUNTIME_INPUTS.flatMap(({ modules }) => modules),
        ...Object.keys(PROCESS_ROOTS),
        ...Object.keys(NO_RUNTIME_INPUTS),
    ]);

    it("declares every module that finds repository files, and every test that starts a program", () => {
        const found = sources
            .filter(({ file, text }) => LOCATES.test(text) || (isTest(file) && STARTS_PROGRAM.test(text)))
            .map(({ file }) => file);
        expect(found).toEqual(expect.arrayContaining([SERVER_PROCESSES]));
        expect(found.filter((file) => !declared.has(file))).toEqual([]);
    });

    it("leaves out only modules whose inputs already run every suite", () => {
        const inputs = Object.values(NO_RUNTIME_INPUTS).flatMap(({ reads }) => (reads ? [reads] : []));
        expect(inputs.filter((file) => !EVERY_SUITE.test(file) && !SCHEMA.test(file))).toEqual([]);
    });
});

describe("test selection on the repository's import graph", () => {
    const select = (changed, suites = ["unit", "integration"]) => selectTests({ suites, changed });

    it("runs no integration spec for a dashboard-only change (pull request 339)", async () => {
        const selection = await select([
            "e2e/navigation.spec.ts",
            "src/web/root.tsx",
            "src/web/root.unit.spec.tsx",
            "src/web/reload-on-failed-script.mts",
            "src/web/reload-on-failed-script.unit.spec.ts",
        ]);
        expect(selection.integration).toEqual({ files: [], total: expect.any(Number) });
        expect(selection.unit.files).toEqual(
            expect.arrayContaining(["src/web/root.unit.spec.tsx", "src/web/reload-on-failed-script.unit.spec.ts"]),
        );
        expect(selection.unit.files.length).toBeLessThan(10);
    }, 120_000);

    it("runs a spec for the modules it only imports dynamically", async () => {
        const spec = "src/__tests__/integration/api/app/pipeline.integration.spec.ts";
        const text = readFileSync(path.join(ROOT, spec), "utf8");
        expect(text).toContain('await import("@/api/app")');
        expect(text).not.toMatch(/from "@\/api\/app"/);
        const selection = await select(["src/api/app/me.routes.ts"], ["integration"]);
        expect(selection.integration.files).toContain(spec);
    }, 120_000);

    it("runs the specs that start a changed module in another process", async () => {
        const selection = await select(["src/api/host/routes.ts"], ["integration"]);
        expect(selection.integration.files).toContain(SERVER_PROCESSES);
    }, 120_000);

    it("runs the Agent protocol specs for a change to the Go Agent (pull request 340)", async () => {
        const selection = await select(["agent/internal/volumes/image/store.go", "agent/go.mod"], ["integration"]);
        expect(selection.integration.files).toEqual(
            expect.arrayContaining(["src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts"]),
        );
    }, 120_000);

    it("runs every integration spec for a schema change", async () => {
        const migration = ["prisma/schema.prisma", "prisma/migrations/20261124120000_member_role/migration.sql"];
        expect((await select(migration, ["integration"])).integration).toEqual({ files: "all" });
    }, 120_000);

    it("runs a suite whole for a helper its specs load (pull request 348)", async () => {
        const selection = await select(["src/__tests__/prisma-test.utils.ts"], ["integration"]);
        expect(selection.integration).toEqual({ files: "all" });
    }, 120_000);
});

describe("keepingEnvironment", () => {
    it("puts back every variable the walk changed, added or removed, as Vitest's graph walk changes NODE_ENV", async () => {
        const before = { ...process.env };
        process.env.FP_KEEP_PROBE = "kept";
        const result = await keepingEnvironment(async () => {
            process.env.NODE_ENV = "development";
            process.env.FP_ADDED_PROBE = "added";
            delete process.env.FP_KEEP_PROBE;
            return "walked";
        });
        expect(result).toBe("walked");
        expect(process.env.NODE_ENV).toBe(before.NODE_ENV);
        expect(process.env.FP_ADDED_PROBE).toBeUndefined();
        expect(process.env.FP_KEEP_PROBE).toBe("kept");
        delete process.env.FP_KEEP_PROBE;
    });

    it("puts the environment back when the walk throws", async () => {
        const before = process.env.NODE_ENV;
        await expect(
            keepingEnvironment(async () => {
                process.env.NODE_ENV = "development";
                throw new Error("walk failed");
            }),
        ).rejects.toThrow("walk failed");
        expect(process.env.NODE_ENV).toBe(before);
    });
});

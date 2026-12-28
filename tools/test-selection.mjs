#!/usr/bin/env node
/**
 * Chooses the Vitest spec files a pull request's changes can affect, for the test jobs of tests.yml.
 *
 *   node tools/test-selection.mjs [--base REF] [--changed FILE]... [--all] SUITE...
 *
 * SUITE is unit (the unit and dom projects) or integration. The changed files are those the commits since REF add,
 * change or delete, and each --changed FILE. For each suite it prints `SUITE=VALUE` for GITHUB_OUTPUT: `"all"`, or a
 * JSON array of the spec files to run, empty when the changes reach none of them. --all selects every spec.
 *
 * A spec is selected when
 * - its import graph reaches a changed file: Vitest's own `vitest related` walk, which follows static and dynamic
 *   imports, setup files and global setups, and skips a module the spec replaces with a mock;
 * - it reads a changed file from disk, or runs one in another process (RUNTIME_INPUTS, PROCESS_ROOTS);
 * - the change touches what every spec loads without importing it (EVERY_SUITE);
 * - the change touches the database schema or its migrations (SCHEMA): every spec;
 * - or, in the integration suite, the change touches a helper of src/__tests__ that a spec of the suite loads: the
 *   helpers start, reset and share the databases every spec of the suite runs on.
 * The nightly report runs every spec of every project, so what a selection misses fails there.
 */
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createVitest } from "vitest/node";
import { changedSince } from "./ci-changes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The Vitest projects of each suite. The tools project always runs whole: its tests read the repository itself. */
const SUITES = { unit: ["unit", "dom"], integration: ["integration"] };

/**
 * What every spec loads without importing it: the dependencies and their patches, Node's version, the compiler and
 * Vitest configuration and the /api/app registries it writes (tools/api-areas.mjs), Prisma's configuration, the
 * Fastploy OS pins and manifests under setup/, the Dockerfiles the platform reads its versions from, and this selection.
 */
export const EVERY_SUITE =
    /^(package\.json|yarn\.lock|\.yarnrc\.yml|\.nvmrc|vitest\.config\.mts|tsconfig[\w.-]*\.json|prisma\.config\.ts|tools\/test-selection\.mjs|tools\/api-areas\.mjs)$|^(\.yarn|setup)\/|(^|\/)Dockerfile[\w.-]*$/;

/**
 * The database schema and its migrations, which the generated Prisma client and every test database
 * (src/__tests__/postgres-global-setup.ts) are made from: every suite runs, as for EVERY_SUITE.
 */
export const SCHEMA = /^prisma\//;

/** The tests' helpers, setups and the workers specs start, not the specs themselves. */
const HARNESS = /^src\/__tests__\/(?!.*\.spec\.tsx?$)/;

/**
 * Files modules read from disk, which no import reaches: a changed file that matches `paths` counts as a change to
 * each of `modules`, so the specs that load one of them run. tools/test-selection.test.mjs fails when a test or module
 * that locates repository files or starts a process is neither here, in PROCESS_ROOTS, nor known to read only what
 * EVERY_SUITE or SCHEMA covers.
 */
export const RUNTIME_INPUTS = [
    {
        // The Agent protocol's fixtures, and the Go Agent and gateway whose contract tests the protocol specs build and run.
        paths: /^agent\//,
        modules: [
            "src/__tests__/agent-protocol.utils.ts",
            "src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts",
            "src/server/compute/agent-session.utils.unit.spec.ts",
        ],
    },
    {
        // The mesh documents the Go Agent's tests apply, which the mesh planner's spec compares with its plans.
        paths: /^agent\/internal\/mesh\/testdata\//,
        modules: ["src/server/compute/mesh-planner.service.unit.spec.ts"],
    },
    {
        // The network documents the Go Agent's tests take, which the network documents' spec compares with its plans.
        paths: /^agent\/internal\/netstack\/testdata\/net\//,
        modules: ["src/__tests__/integration/server/runtime/net-config.integration.spec.ts"],
    },
    {
        // The Agent's proxy.config work, which the protection spec builds and runs into a real proxy.
        paths: /^agent\/internal\/(proxy|proto)\//,
        modules: ["src/__tests__/integration/server/runtime/app-protection.integration.spec.ts"],
    },
    {
        // The proxy, which the public databases' and the protection specs build and serve through.
        paths: /^proxy\//,
        modules: [
            "src/__tests__/integration/server/apps/public-database.proxy.integration.spec.ts",
            "src/__tests__/integration/server/runtime/app-protection.integration.spec.ts",
        ],
    },
    {
        // The registry credentials' vectors, which the Go auth proxy's tests are held to as well.
        paths: /^agent\/protocol\/v1\/testdata\/vectors\/registry-credentials\.json$/,
        modules: ["src/server/utils/registry-credentials.utils.unit.spec.ts"],
    },
    {
        // The docs' fastploy.yaml examples, which must be valid files.
        paths: /^(public\/docs\/[\w-]+|docs\/fastploy-yaml)\.md$/,
        modules: ["src/server/stacks/file/docs-examples.unit.spec.ts"],
    },
    {
        // The public docs, which the docs pages serve and the CLI reference and skill accuracy tests compare with the CLI.
        paths: /^public\/docs\//,
        modules: [
            "src/web/pages/docs/docs-pages.unit.spec.tsx",
            "src/cli/reference.unit.spec.ts",
            "src/cli/skill-accuracy.unit.spec.ts",
        ],
    },
    {
        paths: /^src\/cli\/skills\//,
        modules: ["src/cli/skill.ts", "src/cli/reference.unit.spec.ts", "src/cli/skill-accuracy.unit.spec.ts"],
    },
    {
        // The messages and reasons a failed build, Deployment or cron run gives, which the public docs quote and the
        // accuracy spec looks up in the source.
        paths: /^(src\/(server\/(builds|deployments|runtime)|worker\/jobs)\/|agent\/internal\/runtime\/builds\.go$)/,
        modules: ["src/cli/skill-accuracy.unit.spec.ts"],
    },
    {
        // Specs that list the route folders, which a new or removed route changes without changing any import.
        paths: /^src\/web\/pages\//,
        modules: ["src/api/v1/app/tunnel/database-tunnel.unit.spec.ts"],
    },
    {
        paths: /^vite\.config\.mts$/,
        modules: [
            "src/api/host/spa.ts",
            "src/__tests__/integration/server/workers/server-processes.integration.spec.ts",
        ],
    },
    {
        // The Go backup runner, which the specs of Backups on tasks and of Continuous PostgreSQL build and run against
        // databases, Volumes and MinIO.
        paths: /^backup-runner\//,
        modules: [
            "src/__tests__/integration/server/backups/backup-runner-tasks.integration.spec.ts",
            "src/__tests__/integration/server/backups/database-restore-room.integration.spec.ts",
            "src/__tests__/integration/server/backups/volume-backups-on-tasks.integration.spec.ts",
            "src/__tests__/integration/server/backups/postgres-continuous-backups.integration.spec.ts",
        ],
    },
    {
        // The WAL record the Go backup runner signs, whose signature the control plane checks before it deletes WAL.
        paths: /^backup-runner\/internal\/physicalpostgres\/testdata\//,
        modules: ["src/server/backups/backup-storage.service.unit.spec.ts"],
    },
    // The runtime's scenario corpus, which the unit spec of `decide()` decides again.
    {
        paths: /^src\/__tests__\/fixtures\/runtime-rollouts\//,
        modules: ["src/server/runtime/rollout-decide.utils.unit.spec.ts"],
    },
];

/**
 * Specs that start repository code in another process, each with the modules that process loads first. A spec runs
 * when the changes reach one of its roots, as if it imported them.
 */
export const PROCESS_ROOTS = {
    // The process entry and the API host it starts, and the preload that keeps Socket.IO out of the worker.
    "src/__tests__/integration/server/workers/server-processes.integration.spec.ts": [
        "src/main.ts",
        "src/api/host/server.ts",
        "src/api/host/routes.ts",
        "src/api/host/spa.ts",
        "src/api/host/sign-in-redirect.ts",
        "src/api/host/web-request.ts",
        "e2e/support/worker-without-socket-io.mjs",
    ],
};

/** The changed files, plus each module that reads one of them from disk. */
export function withRuntimeInputs(changed) {
    const modules = RUNTIME_INPUTS.filter(({ paths }) => changed.some((file) => paths.test(file))).flatMap(
        ({ modules }) => modules,
    );
    return [...new Set([...changed, ...modules])];
}

const absolute = (files) => files.map((file) => path.resolve(ROOT, file));
const relative = (spec) => path.relative(ROOT, spec.moduleId);
const quiet = { stdout: process.stderr };

/**
 * Runs `walk` and puts the process environment back as it was. Vitest's Node API changes it while it builds the
 * graph (NODE_ENV becomes "development", among others), and a caller that runs this in its own process before it
 * starts builds and suites would pass it on: a production build with NODE_ENV=development fails to prerender.
 */
export async function keepingEnvironment(walk) {
    const saved = { ...process.env };
    try {
        return await walk();
    } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    }
}

/** Every spec of the projects, each with whether its import graph reaches one of the files. */
async function vitestSpecs(projects, files) {
    const options = { root: ROOT, watch: false, run: true, project: projects, related: absolute(files) };
    const vitest = await createVitest("test", options, {}, quiet);
    try {
        const all = await vitest.globTestSpecifications();
        const affected = new Set((await vitest.getRelevantTestSpecifications()).map(relative));
        return all.map((spec) => ({
            project: spec.project.name,
            file: relative(spec),
            affected: affected.has(relative(spec)),
        }));
    } finally {
        await vitest.close();
    }
}

/**
 * The roots whose import graph reaches one of the files. They run outside Vitest, under tsx or tsc, so they are walked
 * without the projects' setup files and mocks, with the `@` alias that vitest.config.mts and tsconfig.json give them.
 */
async function vitestRoots(roots, files) {
    const options = { config: false, root: ROOT, watch: false, run: true, include: roots, related: absolute(files) };
    const vitest = await createVitest("test", { ...options, alias: { "@": path.join(ROOT, "src") } }, {}, quiet);
    try {
        return new Set((await vitest.getRelevantTestSpecifications()).map(relative));
    } finally {
        await vitest.close();
    }
}

const vitestGraph = {
    specs: (projects, files) => keepingEnvironment(() => vitestSpecs(projects, files)),
    roots: (roots, files) => keepingEnvironment(() => vitestRoots(roots, files)),
};

/** The specs of the projects that the files reach, through their own imports or through a process they start. */
async function affectedSpecs(projects, files, graph) {
    const specs = await graph.specs(projects, files);
    const owners = Object.entries(PROCESS_ROOTS).filter(([owner]) => specs.some(({ file }) => file === owner));
    const roots = owners.flatMap(([, ownRoots]) => ownRoots);
    const reached = roots.length ? await graph.roots(roots, files) : new Set();
    const started = owners.filter(([, ownRoots]) => ownRoots.some((root) => reached.has(root))).map(([owner]) => owner);
    return specs.map((spec) => ({ ...spec, affected: spec.affected || started.includes(spec.file) }));
}

/** The integration suites with a spec that loads a changed helper of src/__tests__, which then run whole. */
async function suitesOnChangedHarness(suites, changed, graph) {
    const harness = changed.filter((file) => HARNESS.test(file));
    const integrationSuites = suites.filter((suite) => suite !== "unit");
    if (!harness.length || !integrationSuites.length) return [];
    const specs = await affectedSpecs(
        integrationSuites.flatMap((suite) => SUITES[suite]),
        harness,
        graph,
    );
    return integrationSuites.filter((suite) =>
        specs.some((spec) => spec.affected && SUITES[suite].includes(spec.project)),
    );
}

/** For each suite, "all" or the spec files to run, with how many specs the suite has. */
export async function selectTests({ suites, changed, all = false }, graph = vitestGraph) {
    const everySuite = (file) => EVERY_SUITE.test(file) || SCHEMA.test(file);
    if (all || changed.some(everySuite)) {
        return Object.fromEntries(suites.map((suite) => [suite, { files: "all" }]));
    }
    const whole = await suitesOnChangedHarness(suites, changed, graph);
    const narrowed = suites.filter((suite) => !whole.includes(suite));
    const projects = narrowed.flatMap((suite) => SUITES[suite]);
    const specs = projects.length ? await affectedSpecs(projects, withRuntimeInputs(changed), graph) : [];
    return Object.fromEntries(
        suites.map((suite) => {
            if (whole.includes(suite)) return [suite, { files: "all" }];
            const own = specs.filter(({ project }) => SUITES[suite].includes(project));
            const files = own.filter(({ affected }) => affected).map(({ file }) => file);
            return [suite, { files: files.sort(), total: own.length }];
        }),
    );
}

/** The GITHUB_OUTPUT lines of a selection. */
export function outputLines(selection) {
    return Object.entries(selection).map(([suite, { files }]) => `${suite}=${JSON.stringify(files)}`);
}

/** A Markdown line per suite for the job summary. */
export function summaryLines(selection) {
    return Object.entries(selection).map(([suite, { files, total }]) =>
        files === "all"
            ? `- ${suite}: every spec`
            : `- ${suite}: ${files.length} of ${total} spec files${files.map((file) => `\n  - \`${file}\``).join("")}`,
    );
}

/** Parses the command line into the suites, the changed files and --all. */
export function parseCommand(argv, changedSinceBase = changedSince) {
    const { values, positionals: suites } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            base: { type: "string" },
            changed: { type: "string", multiple: true },
            all: { type: "boolean" },
        },
    });
    if (!suites.length || suites.some((suite) => !SUITES[suite])) {
        throw new Error(`Name the suites to select, of ${Object.keys(SUITES).join(", ")}.`);
    }
    const changed = [...(values.base ? changedSinceBase(values.base) : []), ...(values.changed ?? [])];
    return { suites, changed, all: values.all ?? false };
}

if (import.meta.main) {
    const selection = await selectTests(parseCommand(process.argv.slice(2)));
    process.stdout.write(`${outputLines(selection).join("\n")}\n`);
    const summary = summaryLines(selection).join("\n");
    process.stderr.write(`${summary}\n`);
    if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Selected tests\n\n${summary}\n`);
}

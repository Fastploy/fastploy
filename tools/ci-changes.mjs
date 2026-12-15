#!/usr/bin/env node
/**
 * Chooses the jobs of tests.yml that a pull request's changes need. tools/test-selection.mjs then chooses the spec
 * files inside the test jobs.
 *
 *   node tools/ci-changes.mjs --base REF [--all] [--force e2e|visual]...
 *
 * It prints `NAME=VALUE` lines for GITHUB_OUTPUT: all, tests, go, workflows, e2e and visual, each true or false, and
 * images, the JSON matrix of the images to build.
 * --all (a manual run, or a change to CI itself) selects every job; --force selects a job its label asks for (run:e2e,
 * run:visual) whatever the changes. It needs no dependencies, so the changes job runs
 * it without an install.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Documentation alone runs no test. */
export const DOCS_PATHS = /^(docs\/|\.agents\/|deploy\/README\.md$|[^/]+\.md$)/;
/**
 * The Agent's tests also replay the runtime's rollout scenario corpus, and go-integration runs them with the drill
 * tools (test-bed.sh, guest.mjs, agent-tests.sh), so a change to either runs them.
 */
export const GO_PATHS =
    /^(agent|backup-runner|proxy)\/|^go\.work(\.sum)?$|^src\/__tests__\/fixtures\/runtime-rollouts\/|^tools\/drills\/(test-bed\.sh|guest\.mjs|agent-tests\.sh)$/;
/** The dashboard's smoke suite runs the production build, so whatever that build or its server reads selects it. */
export const E2E_PATHS =
    /^(src|prisma|e2e|public|\.yarn\/patches)\/|^(package\.json|yarn\.lock|vite\.config\.mts|postcss\.config\.mjs|tsconfig\.json|prisma\.config\.ts|playwright\.config\.ts)$/;
/**
 * The visual baselines cover what the dashboard draws: its pages, components and client code, the formatters its
 * dates and numbers go through, the styles and dependencies they are built from, and the harness itself.
 */
export const VISUAL_PATHS =
    /^(src\/(web|shared\/format)|e2e|public|\.yarn\/patches)\/|^(package\.json|yarn\.lock|vite\.config\.mts|postcss\.config\.mjs|playwright\.config\.ts)$/;
/**
 * The images a pull request builds, without pushing, only when the files that define the build change: each image's
 * Dockerfile, its .dockerignore and the bake file. Sources, dependencies and the pins under setup/ are proven by the
 * tests; the release builds and checks every image before it deploys and refuses to ship one that fails, and the
 * nightly run builds every one. A change to CI itself builds none unless it is a manual run (--all).
 */
export const IMAGES = [
    {
        name: "fastploy",
        context: ".",
        file: "Dockerfile",
        paths: /^(Dockerfile|\.dockerignore|docker-bake\.hcl)$/,
    },
    {
        name: "postgres",
        context: "infra/postgres",
        file: "infra/postgres/Dockerfile",
        paths: /^infra\/postgres\/|^docker-bake\.hcl$/,
    },
    {
        name: "backupRunner",
        context: "backup-runner",
        file: "backup-runner/Dockerfile",
        paths: /^backup-runner\/(Dockerfile|go\.(mod|sum))$|^docker-bake\.hcl$/,
    },
    {
        // Built with bake, which builds each extension image on its major's base, then proven as the Agent runs them.
        name: "databasePostgres",
        bake: "postgres-images",
        paths: /^infra\/(app-postgres|postgres-extensions)\/|^src\/shared\/postgres\/|^tools\/verify\/verify-postgres-images\.mjs$|^docker-bake\.hcl$/,
    },
];

/** The images the changed files select, as the images job's matrix. */
export const selectImages = (changed, all = false) =>
    IMAGES.filter(({ paths }) => all || changed.some((file) => paths.test(file))).map(({ paths, ...image }) => image);

/** actionlint checks the workflows and its own configuration. */
export const WORKFLOW_PATHS = /^\.github\/(workflows\/|actionlint\.ya?ml$)/;
/** A change to how CI selects and runs proves every job still runs: it selects everything. */
export const EVERYTHING = /^(\.github\/(workflows\/tests\.yml|actions\/)|tools\/ci-changes\.mjs$)/;
const UNIT_SPEC = /\.unit\.spec\.tsx?$/;
const FORCEABLE = ["e2e", "visual"];

/** The jobs the changed files need, with every job for `all` or a change to CI, and the forced ones. */
export function planJobs({ changed, all = false, force = [] }) {
    if (all || changed.some((file) => EVERYTHING.test(file))) {
        return {
            all: true,
            tests: true,
            go: true,
            workflows: true,
            e2e: true,
            visual: true,
            images: selectImages(changed, all),
        };
    }
    const specless = changed.filter((file) => !UNIT_SPEC.test(file));
    return {
        all: false,
        tests: changed.some((file) => !DOCS_PATHS.test(file)) || force.length > 0,
        go: changed.some((file) => GO_PATHS.test(file)),
        workflows: changed.some((file) => WORKFLOW_PATHS.test(file)),
        e2e: force.includes("e2e") || specless.some((file) => E2E_PATHS.test(file)),
        visual: force.includes("visual") || specless.some((file) => VISUAL_PATHS.test(file)),
        images: selectImages(changed),
    };
}

/**
 * The files the commits since REF add, change or delete; a renamed file counts as both. Files the job itself writes
 * before it selects, such as caches, are not commits and never select anything.
 */
export function changedSince(base, cwd = ROOT) {
    const output = execFileSync("git", ["diff", "--name-only", "--no-renames", base, "HEAD"], {
        cwd,
        encoding: "utf8",
    });
    return output.split("\n").filter(Boolean);
}

/** Parses the command line into the changed files, --all and the forced jobs. */
export function parseCommand(argv, changedSinceBase = changedSince) {
    const { values } = parseArgs({
        args: argv,
        options: {
            base: { type: "string" },
            all: { type: "boolean" },
            force: { type: "string", multiple: true },
        },
    });
    const force = values.force ?? [];
    const unknown = force.filter((job) => !FORCEABLE.includes(job));
    if (unknown.length) throw new Error(`Only ${FORCEABLE.join(", ")} can be forced, not ${unknown.join(", ")}.`);
    if (!values.base && !values.all) throw new Error("Name the base with --base REF, or select everything with --all.");
    return { changed: values.base ? changedSinceBase(values.base) : [], all: values.all ?? false, force };
}

if (import.meta.main) {
    const jobs = planJobs(parseCommand(process.argv.slice(2)));
    process.stdout.write(
        `${Object.entries(jobs)
            .map(([name, value]) => `${name}=${typeof value === "boolean" ? value : JSON.stringify(value)}`)
            .join("\n")}\n`,
    );
}

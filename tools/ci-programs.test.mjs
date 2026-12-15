/**
 * Every program a test spawns is installed in every CI job that runs the test: the Mac has `go`, `nft` or `mkfs.xfs`, a
 * CI runner or the drill guest often does not.
 *
 * It finds the programs by name:
 * - in the Vitest specs and the test helpers they import (and their projects' setup files): `execFile`,
 *   `execFileSync`, `spawn` and `spawnSync` with a literal program;
 * - in the Go tests (`*_test.go`) and integration-tagged Go files: `exec.Command`, the tests' `run`/`mustRun`
 *   helpers with a literal program, and a `range []string{…}` list of tools the test checks with `command -v`.
 * It maps each spec to its Vitest project and each Go file to its module, and from there to the jobs of tests.yml that
 * run them (`vitest run --project …`, `go test` in a working directory, with the tags its `//go:build` line needs, such
 * as `-tags integration`; a file that needs a tag no job passes, as the drills' `drill`, runs in no job). A job
 * on a CI runner has what every runner image has (below), Go from setup-go and Node from the setup action; the Go
 * integration job runs its tests in the drill guest, which has what its `apt-get install` line adds, through
 * tools/drills/agent-tests.sh, whose text stands for the step that runs it. A program found
 * nowhere fails the test: install it in the job, or, only if every runner or guest has it, add it to the lists below.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import config from "../vitest.config.mts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");

/**
 * Programs on every CI runner without an install step: Ubuntu's own, and those GitHub's Ubuntu 24.04 image ships.
 */
const EVERY_RUNNER = new Map([
    ["sh", "Ubuntu's dash"],
    ["bash", "Ubuntu's shell"],
    ["openssl", "Ubuntu's openssl, which ca-certificates depends on"],
    ...["curl", "git", "jq", "zstd", "unzip", "python3", "gh"].map((name) => [name, "the runner images' tools"]),
    ...["make", "gcc", "cc", "g++"].map((name) => [name, "the runner images' build-essential"]),
    ...["docker", "containerd"].map((name) => [name, "the runner images' Docker Engine"]),
]);
/** Programs in the drill guest's minimal Ubuntu image without an install step: its essential packages and init. */
const EVERY_GUEST = new Map([
    ...["sh", "bash", "dd", "df", "truncate"].map((name) => [name, "coreutils, dash and bash, essential"]),
    ...["mount", "umount", "losetup", "fsfreeze"].map((name) => [name, "util-linux and mount, essential"]),
    ...["systemctl", "systemd-run", "journalctl"].map((name) => [name, "systemd, the container's init"]),
]);
/** The programs of each package an install line names, where they differ from the package's name. */
const PACKAGE_PROGRAMS = {
    xfsprogs: ["mkfs.xfs", "xfs_growfs", "xfs_repair", "xfs_io", "xfs_quota"],
    nftables: ["nft"],
    iproute2: ["ip", "tc", "ss"],
};

/** The packages each `apt-get install` of a script names. */
function aptPackages(text) {
    return [...text.replaceAll("\\\n", " ").matchAll(/apt-get install([^\n&;|>']*)/g)].flatMap(([, list]) =>
        list.split(/\s+/).filter((word) => word && !word.startsWith("-")),
    );
}

/** Repository scripts a job's step runs by path, with the directory their `go test` runs in. */
const SCRIPTS = { "tools/drills/agent-tests.sh": "agent" };

/** The workflow with each step that runs a script in SCRIPTS replaced by the script's text. */
function inlineScripts(workflow) {
    for (const job of Object.values(workflow.jobs)) {
        job.steps = (job.steps ?? []).map((step) => {
            const script = Object.keys(SCRIPTS).find((file) => typeof step.run === "string" && step.run.includes(file));
            return script ? { ...step, run: read(script), "working-directory": SCRIPTS[script] } : step;
        });
    }
    return workflow;
}

/** guest.mjs's exec and exec-test, run by path or through a variable naming it ($guest_mjs). */
const GUEST_EXEC = /guest[._]mjs["']? exec\b/;
const GUEST_TEST = /guest[._]mjs["']? exec-test\b/;

const programsOfPackages = (packages) => packages.flatMap((name) => PACKAGE_PROGRAMS[name] ?? [name]);

/** The projects a `vitest run` command runs: those it names, or every one. */
function vitestProjects(command, projects) {
    if (!/\bvitest run\b/.test(command)) return [];
    const named = [...command.matchAll(/--project[ =](\S+)/g)].map(([, name]) => name);
    return named.length ? named : projects;
}

/** What a job installs and which tests it runs. */
function describeJob(job, { projects }) {
    const steps = job.steps ?? [];
    const runs = steps.filter((step) => typeof step.run === "string");
    const guest = runs.some((step) => GUEST_TEST.test(step.run));
    const installed = guest
        ? [
              ...EVERY_GUEST.keys(),
              ...programsOfPackages(
                  runs.filter((step) => GUEST_EXEC.test(step.run)).flatMap((step) => aptPackages(step.run)),
              ),
          ]
        : [
              ...EVERY_RUNNER.keys(),
              ...(steps.some((step) => step.uses?.startsWith("actions/setup-go@")) ? ["go"] : []),
              ...(steps.some((step) => /^(\.\/\.github\/actions\/setup|actions\/setup-node@)/.test(step.uses ?? ""))
                  ? ["node", "yarn"]
                  : []),
          ];
    const goRuns = runs
        .filter((step) => /\bgo test\b/.test(step.run))
        .map((step) => ({
            module: step["working-directory"] ?? ".",
            tags: new Set(step.run.match(/-tags[ =]([\w,]+)/)?.[1].split(",") ?? []),
        }));
    return {
        installed: new Set(installed),
        projects: new Set(runs.flatMap((step) => vitestProjects(step.run, projects))),
        goRuns,
    };
}

const SPAWN = /\b(?:execFile|execFileSync|execFileAsync|spawn|spawnSync)\(\s*["'`]([^"'`$]+)["'`]/g;
/** exec.Command's first argument, or CommandContext's second: a program named by a variable is not literal. */
const GO_SPAWN = /\bexec\.(?:Command|CommandContext\(\s*[\w.]+(?:\(\))?,)\(?\s*"([^"]+)"/g;
const GO_HELPER = /(?<![.\w])(?:run|mustRun)\(\s*(?:t|ctx|context\.\w+\(\)),\s*"([^"\s]+)"/g;
const GO_TOOL_LIST = /range \[\]string\{([^}]*)\}[^\n]*\n[^\n]*(?:command -v|LookPath)/g;
/** A repository script run by its path is no installed program. */
const programsIn = (text, ...patterns) =>
    patterns
        .flatMap((pattern) => [...text.matchAll(pattern)].map(([, name]) => name))
        .filter((name) => !name.includes("/"));
const goProgramsIn = (text) => [
    ...programsIn(text, GO_SPAWN, GO_HELPER),
    ...[...text.matchAll(GO_TOOL_LIST)].flatMap(([, list]) => [...list.matchAll(/"([^"]+)"/g)].map(([, name]) => name)),
];

const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm;
const isHelper = (file) => file.startsWith("src/__tests__/") || /[.-](?:test|fixture)s?[.-]/.test(path.basename(file));

function resolveImport(from, specifier, files) {
    const base = specifier.startsWith("@/")
        ? `src/${specifier.slice(2)}`
        : specifier.startsWith(".")
          ? path.posix.join(path.posix.dirname(from), specifier)
          : undefined;
    if (!base) return undefined;
    const stem = base.replace(/\.[cm]?js$/, "");
    return [base, ...[".ts", ".tsx", ".mts", "/index.ts"].map((extension) => `${stem}${extension}`)].find((file) =>
        files.has(file),
    );
}

/** The spec and the test helpers it reaches through imports, which run in its process. */
function helpersOf(spec, files) {
    const seen = new Set([spec]);
    const queue = [spec];
    while (queue.length) {
        const file = queue.pop();
        for (const [, specifier] of files.get(file).matchAll(IMPORT)) {
            const target = resolveImport(file, specifier, files);
            if (target && isHelper(target) && !seen.has(target)) {
                seen.add(target);
                queue.push(target);
            }
        }
    }
    return seen;
}

/** Each Vitest project with its spec matcher and the setup files every one of its specs loads. */
function vitestProjectsOf(vitestConfig) {
    return vitestConfig.test.projects.map(({ test }) => ({
        name: test.name,
        matches: (file) =>
            test.include.some((pattern) => path.posix.matchesGlob(file, pattern)) &&
            !(test.exclude ?? []).some((pattern) => path.posix.matchesGlob(file, pattern)),
        setup: [test.setupFiles ?? [], test.globalSetup ?? []].flat(),
    }));
}

/** The programs each Vitest spec, its helpers and its project's setup files spawn, with the jobs that run them. */
function specUses(projects, files) {
    return projects.flatMap((project) =>
        [...files.keys()].filter(project.matches).flatMap((spec) =>
            [...helpersOf(spec, files), ...project.setup].flatMap((file) =>
                programsIn(files.get(file) ?? "", SPAWN).map((program) => ({
                    file,
                    program,
                    runs: (job) => job.projects.has(project.name),
                })),
            ),
        ),
    );
}

/** Operating systems and architectures, which a build constraint names without a job passing them as tags. */
const GO_PLATFORMS = new Set(["linux", "darwin", "windows", "freebsd", "unix", "amd64", "arm64"]);

/**
 * The tags a file's `//go:build` line requires: each name of an `&&` expression that is no platform or negation. An
 * expression with `||` or parentheses requires `integration` if it names it, the only tag CI's jobs pass.
 */
function requiredTags(text) {
    const constraint = text.match(/^\/\/go:build\s+(.*)$/m)?.[1] ?? "";
    if (/\|\||\(/.test(constraint)) return /\bintegration\b/.test(constraint) ? ["integration"] : [];
    return constraint
        .split("&&")
        .map((term) => term.trim())
        .filter((term) => term && !term.startsWith("!") && !GO_PLATFORMS.has(term));
}

/** The programs each Go test, or integration-tagged Go file, spawns, with the jobs that run them. */
function goUses(files) {
    return [...files].flatMap(([file, text]) => {
        const tags = requiredTags(text);
        if (!file.endsWith("_test.go") && !(file.endsWith(".go") && tags.includes("integration"))) return [];
        const module = file.split("/")[0];
        const runs = (job) => job.goRuns.some((run) => run.module === module && tags.every((tag) => run.tags.has(tag)));
        return goProgramsIn(text).map((program) => ({ file, program, runs }));
    });
}

/** Every program a test spawns that a job running it does not install, as `job: file runs program`. */
function missingPrograms({ workflow, files, vitestConfig }) {
    const projects = vitestProjectsOf(vitestConfig);
    const names = projects.map(({ name }) => name);
    const uses = [...specUses(projects, files), ...goUses(files)];
    const missing = Object.entries(workflow.jobs).flatMap(([name, definition]) => {
        const job = describeJob(definition, { projects: names });
        return uses
            .filter((use) => use.runs(job) && !job.installed.has(use.program))
            .map(({ file, program }) => `${name}: ${file} runs ${program}, which the job does not install`);
    });
    return [...new Set(missing)].toSorted();
}

function repository() {
    const tracked = execFileSync("git", ["ls-files", "-z", "--", "src", "agent", "backup-runner", "proxy"], {
        cwd: ROOT,
        encoding: "utf8",
    })
        .split("\0")
        .filter((file) => /\.([cm]?tsx?|go)$/.test(file));
    return {
        workflow: inlineScripts(parse(read(".github/workflows/tests.yml"))),
        files: new Map(tracked.map((file) => [file, read(file)])),
        vitestConfig: config,
    };
}

const real = repository();
const withJob = (name, change) => {
    const workflow = structuredClone(real.workflow);
    change(workflow.jobs[name]);
    return { ...real, workflow };
};
const withoutSetupGo = (job) => {
    job.steps = job.steps.filter((step) => !step.uses?.startsWith("actions/setup-go@"));
};
const guestInstall = (job) => job.steps.find((step) => step.run?.includes("apt-get install"));

describe("programs the tests spawn", () => {
    it("are installed in every CI job that runs the tests", () => {
        expect(missingPrograms(real)).toEqual([]);
    });

    it("are installed in every nightly job that runs the tests, and a missing Go fails", () => {
        const nightly = { ...real, workflow: inlineScripts(parse(read(".github/workflows/nightly.yml"))) };
        expect(missingPrograms(nightly)).toEqual([]);
        const planted = structuredClone(nightly.workflow);
        withoutSetupGo(planted.jobs.quality);
        expect(missingPrograms({ ...nightly, workflow: planted })).toEqual(
            expect.arrayContaining([
                "quality: src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts runs go, which the job does not install",
            ]),
        );
    });

    it("finds the specs that build the Go Agent in the integration job", () => {
        expect(missingPrograms(withJob("integration", withoutSetupGo))).toEqual(
            expect.arrayContaining([
                "integration: src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts runs go, which the job does not install",
            ]),
        );
    });

    it("finds the drill guest's packages the Go integration tests need", () => {
        const withoutXfs = withJob("go-integration", (job) => {
            guestInstall(job).run = guestInstall(job).run.replace(" xfsprogs", "");
        });
        expect(missingPrograms(withoutXfs)).toEqual(
            expect.arrayContaining([
                "go-integration: agent/internal/volumes/image/store_integration_test.go runs mkfs.xfs, which the job does not install",
                "go-integration: agent/internal/volumes/image/store_integration_test.go runs xfs_io, which the job does not install",
            ]),
        );
        const firewallTest = [
            "//go:build integration",
            "",
            "package hostsecurity",
            "",
            'func TestFirewall(t *testing.T) { mustRun(t, "nft", "-f", rules); exec.Command("ip", "netns", "add", "a") }',
        ].join("\n");
        const files = new Map([
            ...real.files,
            ["agent/internal/hostsecurity/firewall_integration_test.go", firewallTest],
        ]);
        // The job installs nftables and iproute2 for the firewall's, the mesh's, the container network's and the
        // registry's, the builds' and the volume copies' tests: without them, a test that runs nft or ip is caught.
        const withoutFirewallTools = withJob("go-integration", (job) => {
            for (const step of job.steps) {
                if (typeof step.run === "string") step.run = step.run.replace(" nftables iproute2", "");
            }
        });
        expect(missingPrograms({ ...real, files })).toEqual([]);
        expect(missingPrograms({ ...withoutFirewallTools, files })).toEqual([
            "go-integration: agent/internal/firewall/firewall_integration_test.go runs ip, which the job does not install",
            "go-integration: agent/internal/firewall/firewall_integration_test.go runs nft, which the job does not install",
            "go-integration: agent/internal/hostsecurity/firewall_integration_test.go runs ip, which the job does not install",
            "go-integration: agent/internal/hostsecurity/firewall_integration_test.go runs nft, which the job does not install",
            "go-integration: agent/internal/mesh/mesh_integration_test.go runs ip, which the job does not install",
            "go-integration: agent/internal/mesh/mesh_integration_test.go runs nft, which the job does not install",
            "go-integration: agent/internal/netstack/netstack_integration_test.go runs ip, which the job does not install",
            "go-integration: agent/internal/netstack/netstack_integration_test.go runs nft, which the job does not install",
            "go-integration: agent/internal/registry/registry_integration_test.go runs ip, which the job does not install",
            "go-integration: agent/internal/runtime/builds_integration_test.go runs ip, which the job does not install",
            "go-integration: agent/internal/volumes/copy_integration_test.go runs ip, which the job does not install",
        ]);
        const installed = withJob("go-integration", (job) => {
            guestInstall(job).run = guestInstall(job).run.replace(" xfsprogs", " xfsprogs nftables iproute2");
        });
        expect(missingPrograms({ ...installed, files })).toEqual([]);
    });

    it("skips a Go file whose build tags no job passes, and a program named by a variable", () => {
        const drill = [
            "//go:build integration && drill && linux",
            "",
            "package volumes",
            "",
            'func TestDrill(t *testing.T) { exec.Command("fio", "--name=x"); exec.Command(binary, "volumes", "grow") }',
        ].join("\n");
        const integration = drill.replace(" && drill", "");
        const files = new Map([...real.files, ["agent/internal/volumes/drill_test.go", drill]]);
        expect(missingPrograms({ ...real, files })).toEqual([]);
        files.set("agent/internal/volumes/drill_test.go", integration);
        expect(missingPrograms({ ...real, files })).toEqual([
            "go-integration: agent/internal/volumes/drill_test.go runs fio, which the job does not install",
        ]);
    });

    it("finds a program a unit spec's helper spawns, and allows those every runner has", () => {
        const files = new Map([
            ...real.files,
            ["src/server/apps/helm.unit.spec.ts", 'import { install } from "@/__tests__/helm-test.utils";\n'],
            [
                "src/__tests__/helm-test.utils.ts",
                'export const install = () => execFileSync("helm", ["install"]) && spawnSync("sh", ["-c", ":"]);\n',
            ],
        ]);
        expect(missingPrograms({ ...real, files })).toEqual([
            "check: src/__tests__/helm-test.utils.ts runs helm, which the job does not install",
        ]);
    });
});

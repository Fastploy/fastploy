import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { E2E_PATHS, IMAGES, planJobs, VISUAL_PATHS } from "./ci-changes.mjs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const workflow = (name) => parse(read(`.github/workflows/${name}`));
const scripts = JSON.parse(read("package.json")).scripts;

/** A step's command with a leading `yarn <script>` replaced by the script, so `yarn test:coverage` reads as Vitest. */
function expandYarnScript(run) {
    const [, script, rest = ""] = run.match(/^yarn ([\w:-]+)(.*)$/s) ?? [];
    return scripts[script] ? `${scripts[script]}${rest}` : run;
}

/** Whether a command runs the `integration` project: Vitest with no --project, or that project by name. */
const runsIntegrationProject = (command) =>
    /\bvitest run\b/.test(command) && (!/--project\b/.test(command) || /--project[ =]integration(\s|$)/.test(command));

/** Every job of the workflows whose steps run an integration Vitest project, named `<workflow>/<job>`. */
function jobsRunningIntegrationTests() {
    return ["tests.yml", "nightly.yml"].flatMap((name) =>
        Object.entries(workflow(name).jobs)
            .filter(([, job]) =>
                (job.steps ?? []).some((step) => step.run && runsIntegrationProject(expandYarnScript(step.run))),
            )
            .map(([job, definition]) => ({
                name: `${name}/${job}`,
                job: definition,
            })),
    );
}

describe("CI jobs", () => {
    it("install Go from the Agent's go.mod wherever the integration tests run", () => {
        const jobs = jobsRunningIntegrationTests();
        expect(jobs.map(({ name }) => name)).toEqual(
            expect.arrayContaining(["tests.yml/integration", "nightly.yml/quality"]),
        );
        const withoutGo = jobs
            .filter(
                ({ job }) =>
                    !job.steps.some(
                        (step) =>
                            step.uses?.startsWith("actions/setup-go@") &&
                            step.with?.["go-version-file"] === "agent/go.mod",
                    ),
            )
            .map(({ name }) => name);
        expect(withoutGo).toEqual([]);
    });

    it("run every Vitest project every night", async () => {
        const { default: config } = await import("../vitest.config.mts");
        const projects = config.test.projects.map(({ test }) => test.name);
        const ran = (nightly) =>
            new Set(
                Object.values(nightly.jobs)
                    .flatMap((job) => job.steps ?? [])
                    .flatMap((step) => [...(step.run ?? "").matchAll(/--project[ =](\S+)/g)].map(([, name]) => name)),
            );
        const nightly = workflow("nightly.yml");
        expect(projects.filter((name) => !ran(nightly).has(name))).toEqual([]);
        // A project dropped from the nightly run fails here.
        const planted = structuredClone(nightly);
        planted.jobs.quality.steps = planted.jobs.quality.steps.map((step) => ({
            ...step,
            run: step.run?.replace("--project integration ", ""),
        }));
        expect(projects.filter((name) => !ran(planted).has(name))).toEqual(["integration"]);
    });

    it("keep the integration specs off the internet", async () => {
        const { default: config } = await import("../vitest.config.mts");
        const setups = Object.fromEntries(config.test.projects.map(({ test }) => [test.name, test.setupFiles]));
        expect(setups.integration).toContain("src/__tests__/no-internet-setup.ts");
    });

    // tools/no-engine-words.test.mjs refuses an engine name anywhere in the workflows and the Vitest config.
    it("run no rollout canary or recording check (ADR 0034)", () => {
        for (const name of ["tests.yml", "nightly.yml"]) {
            expect(read(`.github/workflows/${name}`), name).not.toMatch(/ROLLOUT_CANARY|ROLLOUT_RECORDINGS/i);
        }
    });

    it("count a full run and the integration projects as integration tests, and the other projects not", () => {
        expect(runsIntegrationProject(expandYarnScript("yarn test:coverage --maxWorkers=3"))).toBe(true);
        expect(runsIntegrationProject("yarn vitest run --project integration --maxWorkers=3")).toBe(true);
        expect(runsIntegrationProject("yarn vitest run --project unit --project dom --project tools")).toBe(false);
        expect(runsIntegrationProject(expandYarnScript("yarn typecheck"))).toBe(false);
    });

    it("never needs the local gate on a pull request, and pushes no image there", () => {
        const text = read(".github/workflows/tests.yml");
        expect(text).not.toMatch(/local-gate|gate\.mjs|workflow_call|--push|docker login/);
        expect(read(".github/workflows/nightly.yml")).not.toContain("gate.mjs");
    });

    it("keep the release App's key off every job of pull request CI, and merge without a checkout", () => {
        const holders = (jobs) =>
            Object.keys(jobs).filter((name) => JSON.stringify(jobs[name]).includes("RELEASE_APP_PRIVATE_KEY"));
        const { jobs } = workflow("tests.yml");
        expect(holders(jobs)).toEqual([]);
        const planted = structuredClone(jobs);
        planted.ready.steps.push({
            with: { "private-key": `\${{ secrets.RELEASE_APP_PRIVATE_KEY }}` },
        });
        expect(holders(planted)).toEqual(["ready"]);
        // merge.yml runs as it is on main, after CI, and runs no pull request's code: no checkout.
        const merge = workflow("merge.yml");
        expect(merge.on).toEqual({
            workflow_run: { workflows: ["CI"], types: ["completed"] },
        });
        expect(merge.jobs.merge["runs-on"]).toBe("ubuntu-24.04");
        expect(merge.jobs.merge.steps.some((step) => step.uses?.startsWith("actions/checkout@"))).toBe(false);
        expect(merge.jobs.merge.permissions).toEqual({
            contents: "read",
            "pull-requests": "read",
            actions: "read",
        });
    });

    it("read each release secret only in the jobs whose environment holds it", () => {
        const readers = (secret) =>
            readdirSync(new URL("../.github/workflows", import.meta.url))
                .filter((name) => name.endsWith(".yml"))
                .flatMap((name) =>
                    Object.entries(workflow(name).jobs)
                        .filter(([, job]) => JSON.stringify(job).includes(`secrets.${secret}`))
                        .map(([job, { environment }]) => `${name} ${job}: ${environment}`),
                );

        expect(readers("RELEASE_SIGNING_KEY")).toEqual(["build-release.yml build: release"]);
        expect(readers("RELEASE_APP_PRIVATE_KEY")).toEqual([
            "build-release.yml prepare: production",
            "merge.yml merge: merge",
        ]);
    });

    // The checkout's token would stay in .git/config, readable by every later step, a pull request's code included.
    it("leave no checkout's token on disk", () => {
        for (const name of readdirSync(new URL("../.github/workflows", import.meta.url))) {
            if (!name.endsWith(".yml")) continue;
            for (const [job, { steps = [] }] of Object.entries(workflow(name).jobs)) {
                for (const step of steps.filter((candidate) => candidate.uses?.startsWith("actions/checkout@"))) {
                    expect(step.with?.["persist-credentials"], `${name} ${job}`).toBe(false);
                }
            }
        }
    });

    it("run every job on GitHub-hosted runners", () => {
        const names = readdirSync(new URL("../.github/workflows", import.meta.url)).filter((name) =>
            name.endsWith(".yml"),
        );
        for (const name of names) {
            for (const [job, { "runs-on": runner }] of Object.entries(workflow(name).jobs)) {
                expect(runner, `${name} ${job}`).toBe("ubuntu-24.04");
            }
        }
    });
});

describe("CI test selection", () => {
    const jobs = workflow("tests.yml").jobs;
    const step = (job, name) => jobs[job].steps.find((candidate) => candidate.name === name);
    const mergeStep = (name) => workflow("merge.yml").jobs.merge.steps.find((candidate) => candidate.name === name);
    const selectionRun = (job) =>
        (jobs[job].steps.find((candidate) => candidate.run?.includes("tools/test-selection.mjs"))?.run ?? "")
            .replace(/\s+/g, " ")
            .trim();

    it("selects the specs with tools/test-selection.mjs from the pull request base, every one when asked", () => {
        expect(selectionRun("check")).toBe(
            `node tools/test-selection.mjs --base "$BASE" \${{ needs.changes.outputs.all == 'true' && '--all' || '' }} unit >> "$GITHUB_OUTPUT"`,
        );
        expect(selectionRun("select")).toBe(
            `node tools/test-selection.mjs --base "$BASE" \${{ needs.changes.outputs.all == 'true' && '--all' || '' }} integration >> "$GITHUB_OUTPUT"`,
        );
        for (const job of ["check", "select"]) {
            expect(jobs[job].env.BASE, job).toBe(`\${{ github.event.pull_request.base.sha || 'HEAD^' }}`);
            expect(jobs[job].if, job).toBe("needs.changes.outputs.tests == 'true'");
        }
    });

    it("runs only the selected specs, and skips a job none of whose specs were selected", () => {
        expect(step("check", "Run the selected unit and DOM specs").if).toBe("steps.select.outputs.unit != '[]'");
        expect(jobs.integration.if).toBe("needs.select.outputs.integration != '[]'");
        expect(step("integration", "Run the selected integration specs").env.SPECS).toBe(
            `\${{ needs.select.outputs.integration }}`,
        );
        for (const [job, name] of [
            ["check", "Run the selected unit and DOM specs"],
            ["integration", "Run the selected integration specs"],
        ]) {
            expect(step(job, name).run, job).toContain(`mapfile -t specs < <(jq -r 'arrays | .[]' <<<"$SPECS")`);
            expect(step(job, name).run, job).toMatch(/yarn vitest run --project .* "\$\{specs\[@\]\}"\n$/);
        }
        // The tools tests read the repository itself, so they always run whole.
        expect(jobs.check.steps.map((candidate) => candidate.run)).toContain(
            "yarn vitest run --project tools --maxWorkers=4",
        );
    });

    it("runs every static check, actionlint only for workflow changes, and the API check without blocking", () => {
        const runs = jobs.check.steps.map((candidate) => candidate.run ?? "").join("\n");
        for (const command of [
            "yarn lint",
            "yarn lint:design",
            "yarn doctor",
            "yarn typecheck",
            "yarn quality:static",
            "tools/ratchet.mjs",
            "yarn lint:oxlint",
        ]) {
            expect(runs, command).toContain(command);
        }
        expect(step("check", "Check the workflows with actionlint").if).toBe(
            "needs.changes.outputs.workflows == 'true'",
        );
        expect(step("check", "Report breaking changes to the REST API")["continue-on-error"]).toBe(true);
    });

    it("builds the dashboard once for the e2e and visual suites", () => {
        const runs = jobs.e2e.steps.map((candidate) => candidate.run).filter(Boolean);
        expect(runs.filter((run) => /e2e:build|yarn e2e(:visual)?$/.test(run))).toEqual(["yarn e2e:build"]);
        expect(runs).toEqual(
            expect.arrayContaining([
                "yarn playwright test --forbid-only --project=dashboard",
                "yarn playwright test --forbid-only --project=visual",
            ]),
        );
    });

    it("uploads each e2e suite's report, results and logs before the next suite writes over them", () => {
        // The visual run reuses e2e/.output: an upload after it would keep the visual run's files in place of the smoke
        // suite's evidence.
        const suite = (step) => step.run?.match(/^yarn playwright test --forbid-only --project=(\w+)$/)?.[1];
        const uploads = (steps) => steps.filter((step) => step.uses?.startsWith("actions/upload-artifact@"));
        for (const job of [jobs.e2e, workflow("nightly.yml").jobs.e2e]) {
            const order = job.steps.flatMap((step) => {
                if (suite(step)) return [`run ${suite(step)}`];
                return uploads([step]).map(() => `upload ${step.with.name}`);
            });
            expect(order).toEqual(["run dashboard", "upload e2e-dashboard", "run visual", "upload e2e-visual"]);
            for (const name of ["dashboard", "visual"]) {
                const run = job.steps.find((step) => suite(step) === name);
                const [upload] = uploads(job.steps).filter((step) => step.with.name === `e2e-${name}`);
                expect(run.id).toBe(name);
                expect(upload.if).toBe(`\${{ !cancelled() && steps.${name}.outcome == 'failure' }}`);
                expect(upload.with.path.split("\n").filter(Boolean)).toEqual([
                    "e2e/.output/report",
                    "e2e/.output/test-results",
                    "e2e/.output/migrate.log",
                    "e2e/.output/api.log",
                    "e2e/.output/worker.log",
                ]);
            }
        }
    });

    it("ends with a job that needs every other one, and merges only the owner's pull requests", () => {
        // A job added to tests.yml but not to the ready job's needs would never block a merge: it fails here.
        const unlisted = (workflow) =>
            Object.keys(workflow.jobs).filter((name) => name !== "ready" && !workflow.jobs.ready.needs.includes(name));
        expect(unlisted({ jobs })).toEqual([]);
        const planted = structuredClone({ jobs });
        planted.jobs.ready.needs = planted.jobs.ready.needs.filter((name) => name !== "go-integration");
        expect(unlisted(planted)).toEqual(["go-integration"]);
        const merge = workflow("merge.yml").jobs.merge;
        expect(merge.if).toBe(
            "github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.conclusion == 'success'",
        );
        expect(merge.env.SHA).toBe(`\${{ github.event.workflow_run.head_sha }}`);
        // A run whose ready job was skipped (a label-only run) or that checked an older head merges nothing; a
        // draft, a hold or another author leaves the merge to a person.
        const decide = mergeStep("Decide the merge");
        expect(decide.env.OWNER).toBe(`\${{ vars.AUTO_MERGE_AUTHOR }}`);
        const decided = (answers) => {
            const directory = mkdtempSync(path.join(os.tmpdir(), "fastploy-merge-"));
            try {
                const output = path.join(directory, "output");
                writeFileSync(output, "");
                // A fake gh that answers each call by its arguments, and fails on any call it was not given.
                const gh = path.join(directory, "gh");
                const cases = Object.entries(answers)
                    .map(([pattern, answer], index) => {
                        writeFileSync(path.join(directory, `answer-${index}`), `${answer}\n`);
                        return `  *${JSON.stringify(pattern)}*) cat "${directory}/answer-${index}" ;;`;
                    })
                    .join("\n");
                writeFileSync(gh, `#!/bin/bash\ncase "$*" in\n${cases}\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
                execFileSync("bash", ["-c", decide.run], {
                    env: {
                        PATH: `${directory}:/usr/bin:/bin`,
                        GITHUB_OUTPUT: output,
                        GH_REPO: "Fastploy/fastploy",
                        RUN: "1",
                        PR: "7",
                        SHA: "head",
                        OWNER: "owner",
                        RELEASE_ONLY: decide.env.RELEASE_ONLY,
                    },
                    stdio: "ignore",
                });
                return readFileSync(output, "utf8").split("\n")[0];
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        };
        const green = {
            "actions/runs/1/jobs": "success",
            headRefOid: "OPEN false owner head",
            "--json labels": "",
            "git/ref/heads/main": "main",
            "compare/main...head": "main",
            "pulls/7/files": "src/main.ts",
            "--json title": "feat: x",
        };
        expect(decided(green)).toBe("action=merge");
        expect(decided({ ...green, "actions/runs/1/jobs": "skipped" })).toBe("action=none");
        expect(decided({ ...green, headRefOid: "OPEN true owner head" })).toBe("action=none");
        expect(decided({ ...green, headRefOid: "OPEN false someone head" })).toBe("action=none");
        expect(decided({ ...green, headRefOid: "OPEN false owner newer" })).toBe("action=none");
        expect(decided({ ...green, headRefOid: "MERGED false owner head" })).toBe("action=none");
        expect(decided({ ...green, "--json labels": "merge: hold" })).toBe("action=none");
        // Dependabot's updates wait for a person, whatever their kind.
        expect(decided({ ...green, headRefOid: "OPEN false app/dependabot head" })).toBe("action=none");
        // main moved on: the branch is updated, unless main gained only release commits.
        const moved = { ...green, "compare/main...head": "older" };
        expect(decided({ ...moved, "compare/older...main": "false" })).toBe("action=update");
        expect(decided({ ...moved, "compare/older...main": "true" })).toBe("action=merge");
        // Three tries of exactly this command: it merges only the head CI checked.
        expect(mergeStep("Merge the green pull request").run).toBe(
            [
                "for attempt in 1 2 3; do",
                `  gh pr merge "$PR" --squash --match-head-commit "$SHA" --subject "$TITLE (#$PR)" --body '' && exit 0`,
                '  [ "$attempt" = 3 ] || sleep 20',
                "done",
                "exit 1",
                "",
            ].join("\n"),
        );
        // The App may write workflows only when the pull request changes them.
        expect(decide.run).toContain("workflows=write");
        expect(mergeStep("Update the branch with main").run).toContain('gh pr update-branch "$PR"');
    });

    it("merges past release commits only, and updates the branch for anything else", () => {
        // GitHub's compare of the head's merge base with main as it is now, cut to what the filter reads.
        const releaseOnly = (compare) =>
            execFileSync("jq", [mergeStep("Decide the merge").env.RELEASE_ONLY], {
                input: JSON.stringify(compare),
                encoding: "utf8",
            }).trim();
        const release = (version = "0.60.1") => ({
            author: { login: "fastploy-release[bot]" },
            commit: { message: `chore(release): v${version}` },
        });
        const version = {
            filename: "package.json",
            patch: '@@ -1,4 +1,4 @@\n-    "version": "0.60.0",\n+    "version": "0.60.1",',
        };
        const compare = (commits, files) => ({
            status: "ahead",
            ahead_by: commits.length,
            commits,
            files,
        });
        const releaseFiles = [
            { filename: "CHANGELOG.md", patch: "@@ +1 @@\n+## 0.60.1" },
            version,
            { filename: "agent/version.json" },
        ];

        expect(releaseOnly(compare([release()], releaseFiles))).toBe("true");
        expect(releaseOnly(compare([release("0.60.1"), release("0.60.2")], releaseFiles))).toBe("true");
        // A code commit, even one dressed as a release, a release commit by anyone but the App, a release that
        // changed more than the version in package.json or another file, and a main that is not simply ahead.
        expect(releaseOnly(compare([release(), { ...release(), commit: { message: "fix: x" } }], releaseFiles))).toBe(
            "false",
        );
        expect(releaseOnly(compare([{ ...release(), author: { login: "owner" } }], releaseFiles))).toBe("false");
        const dependency = {
            filename: "package.json",
            patch: `${version.patch}\n-        "tar": "^7.5.23",\n+        "tar": "^8.0.2",`,
        };
        expect(releaseOnly(compare([release()], [dependency]))).toBe("false");
        expect(releaseOnly(compare([release()], [...releaseFiles, { filename: "src/main.ts" }]))).toBe("false");
        expect(
            releaseOnly({
                ...compare([release()], releaseFiles),
                status: "diverged",
            }),
        ).toBe("false");
        expect(releaseOnly({ ...compare([release()], releaseFiles), ahead_by: 300 })).toBe("false");
    });

    it("runs again when a run:* label or the hold is removed, and ignores other labels", () => {
        const runs = (action, name) =>
            evaluate(jobs.changes.if, {
                github: { event: { action, label: { name } } },
            });
        expect(runs("synchronize", "")).toBe(true);
        expect(runs("labeled", "run:visual")).toBe(true);
        expect(runs("labeled", "dependencies")).toBe(false);
        expect(runs("labeled", "merge: hold")).toBe(false);
        expect(runs("unlabeled", "merge: hold")).toBe(true);
        expect(runs("unlabeled", "run:e2e")).toBe(true);
        expect(runs("unlabeled", "dependencies")).toBe(false);
        expect(workflow("tests.yml").on.pull_request.types).toContain("unlabeled");
    });

    it("builds the images whose build inputs changed, and pushes none", () => {
        const names = (...changed) => planJobs({ changed }).images.map(({ name }) => name);
        expect(names("src/web/pages/page.tsx")).toEqual([]);
        expect(names("Dockerfile")).toEqual(["fastploy"]);
        expect(names(".dockerignore")).toEqual(["fastploy"]);
        // Sources, dependencies, pins and release tools are proven by the tests and by the release's own image check.
        expect(names("setup/server-bundle/bundle.base.json", "yarn.lock", "package.json")).toEqual([]);
        expect(names("tools/server-bundle.mjs")).toEqual([]);
        // A change to CI runs every test job but builds no image; a manual run builds them all.
        expect(names(".github/workflows/tests.yml")).toEqual([]);
        expect(names("backup-runner/Dockerfile")).toEqual(["backupRunner"]);
        expect(names("docker-bake.hcl")).toEqual(["fastploy", "postgres", "backupRunner", "databasePostgres"]);
        expect(names("infra/postgres-extensions/collect.sh", "src/shared/postgres/postgres-extensions.json")).toEqual([
            "databasePostgres",
        ]);
        expect(planJobs({ changed: [], all: true }).images).toHaveLength(4);
        // Every image of the release's bake file has a rule.
        const baked = [...read("docker-bake.hcl").matchAll(/^target "([a-z-]+)"/gm)].map(([, name]) => name);
        // The PostgreSQL bases and their extension images build together, as one bake group.
        expect(baked.filter((name) => !name.startsWith("_"))).toHaveLength(IMAGES.length + 1);
        expect(jobs.images.strategy.matrix.include).toBe(`\${{ fromJSON(needs.changes.outputs.images) }}`);
    });
});

describe("CI job selection", () => {
    const plan = (...changed) => planJobs({ changed });

    it("runs nothing but its end for documentation alone", () => {
        expect(plan("docs/cli.md", "README.md", ".agents/skills/x/SKILL.md")).toMatchObject({
            tests: false,
            go: false,
            e2e: false,
            visual: false,
        });
    });

    it("runs every job for a manual run or a change to CI, and the jobs a label forces", () => {
        expect(planJobs({ changed: [".github/workflows/tests.yml"] })).toMatchObject({ all: true, e2e: true });
        expect(planJobs({ changed: [], all: true })).toMatchObject({
            all: true,
            e2e: true,
            visual: true,
        });
        expect(planJobs({ changed: ["docs/a.md"], force: ["visual"] })).toMatchObject({
            tests: true,
            visual: true,
            e2e: false,
        });
        expect(plan(".github/workflows/nightly.yml")).toMatchObject({
            workflows: true,
            all: false,
        });
        expect(plan("agent/main.go")).toMatchObject({ go: true, e2e: false });
        expect(plan("proxy/internal/server/router.go")).toMatchObject({
            go: true,
            e2e: false,
        });
        expect(plan("go.work")).toMatchObject({ go: true });
        expect(plan("src/__tests__/fixtures/runtime-rollouts/starts-crashing.json")).toMatchObject({ go: true });
        // A unit spec changes no screen and is not in the production build.
        expect(plan("src/server/apps/app.service.unit.spec.ts")).toMatchObject({
            tests: true,
            e2e: false,
        });
    });

    it("runs the e2e suite for everything the production build and its server read, and not for docs", () => {
        for (const file of [
            "src/web/pages/page.tsx",
            "prisma/schema.prisma",
            "e2e/auth.spec.ts",
            "public/favicon.ico",
            ".yarn/patches/docker-modem-npm-5.0.7-b8fb5edc71.patch",
            "package.json",
            "yarn.lock",
            "vite.config.mts",
            "postcss.config.mjs",
            "tsconfig.json",
            "prisma.config.ts",
            "playwright.config.ts",
        ]) {
            expect(E2E_PATHS.test(file), file).toBe(true);
        }
        expect(E2E_PATHS.test("docs/cli.md")).toBe(false);
        expect(E2E_PATHS.test("agent/main.go")).toBe(false);
    });

    it("runs the visual tests for what the dashboard draws and for the harness, and not for the server alone", () => {
        for (const file of [
            "src/web/globals.css",
            "src/web/components/ui/button.tsx",
            "src/web/lib/utils/utils.ts",
            "src/shared/format/date.ts",
            "e2e/visual.spec.ts",
            "e2e/visual.spec.ts-snapshots/overview-desktop.png",
            "public/favicon.ico",
            "package.json",
            "playwright.config.ts",
        ]) {
            expect(VISUAL_PATHS.test(file), file).toBe(true);
        }
        expect(VISUAL_PATHS.test("src/server/apps/app.service.ts")).toBe(false);
        expect(VISUAL_PATHS.test("docs/design-system.md")).toBe(false);
    });
});

/** The files and directories the Dockerfile copies from the build context, without `COPY . .` and stage copies. */
function copiedSources(dockerfile) {
    return (
        dockerfile
            .split("\n")
            .filter((line) => /^COPY\s/.test(line) && !/--from=/.test(line))
            .flatMap((line) => {
                const parts = line
                    .split(/\s+/)
                    .slice(1)
                    .filter((part) => !part.startsWith("--"));
                return parts.slice(0, -1);
            })
            .filter((source) => source !== ".")
            // A directory counts through any file in it.
            .map((source) =>
                statSync(new URL(`../${source}`, import.meta.url)).isDirectory()
                    ? `${source.replace(/\/$/, "")}/file`
                    : source,
            )
    );
}

describe("the application image", () => {
    it("copies only files that exist, and no Release Please manifest", () => {
        // copiedSources reads each source from disk, so a removed file fails here.
        const sources = copiedSources(read("Dockerfile"));
        expect(sources).toContain("tools/agent-version.mjs");
        expect(sources).not.toContain(".release-please-manifest.json");
    });

    it("signs the release with the build secret, and carries no SBOM or provenance attestation", () => {
        const bake = read("docker-bake.hcl");
        expect(bake).toContain('secret = ["id=release_signing_key,env=RELEASE_SIGNING_KEY"]');
        expect(bake).not.toContain("attest");
        expect(read("Dockerfile")).toContain("--mount=type=secret,id=release_signing_key");
    });
});

/** Evaluates a workflow expression with the given contexts. */
function evaluate(expression, context) {
    const js = String(expression)
        .trim()
        .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
        .replace(/([!=])=/g, "$1==")
        .replace(/\.([a-z]+(?:-[a-z]+)+)/g, '["$1"]');
    /** An object of the context whose missing properties read as '', as GitHub's do. */
    const blank = (value) =>
        value && typeof value === "object"
            ? new Proxy(value, {
                  get: (target, key) => (key in target ? blank(target[key]) : ""),
              })
            : value;
    const scope = {
        startsWith: (text, prefix) => String(text).startsWith(prefix),
        contains: (text, part) => String(text).includes(part),
        cancelled: () => false,
        always: () => true,
        vars: blank(context.vars ?? {}),
        inputs: blank(context.inputs ?? {}),
        needs: blank(context.needs ?? {}),
        github: blank(context.github ?? {}),
    };
    return new Function("scope", `with (scope) { return (${js}); }`)(scope);
}

describe("the Release workflow", () => {
    const release = workflow("build-release.yml");
    const { jobs } = release;

    it("runs the Zeeli Vault jobs in the production environment with an OIDC token", () => {
        const vaultJobs = Object.entries(jobs).filter(([, job]) =>
            (job.steps ?? []).some((step) => step.run?.includes("zeeli-vault github run")),
        );
        expect(vaultJobs.map(([name]) => name).sort()).toEqual(["prepare", "ship"]);
        for (const [name, job] of vaultJobs) {
            expect(job.environment, name).toBe("production");
            expect(job.permissions["id-token"], name).toBe("write");
        }
    });

    it("releases each push to main but its own release commit, one release at a time", () => {
        expect(Object.keys(release.on)).toEqual(["push", "workflow_dispatch"]);
        expect(release.on.workflow_dispatch.inputs.mode.options).toEqual([
            "release",
            "upgrade",
            "initialize",
            "restore",
        ]);
        // Each stage waits in a group of its own; a run that releases nothing never enters one.
        expect(release.concurrency).toBeUndefined();
        for (const job of ["prepare", "build", "ship"]) {
            expect(jobs[job].concurrency, job).toEqual({
                group: `release-${job}`,
                "cancel-in-progress": false,
            });
        }
        expect(jobs.decide.concurrency).toBeUndefined();
        expect(jobs.prepare.if).toBe("needs.decide.outputs.release == 'true'");
        const decide = jobs.decide.steps[0].run;
        const runs = (env) => {
            const directory = mkdtempSync(path.join(os.tmpdir(), "fastploy-decide-"));
            try {
                const output = path.join(directory, "output");
                writeFileSync(output, "");
                execFileSync("bash", ["-c", decide], {
                    env: {
                        PATH: process.env.PATH,
                        GITHUB_OUTPUT: output,
                        EVENT: "push",
                        AUTO_RELEASE: "",
                        ...env,
                    },
                });
                return readFileSync(output, "utf8").trim() === "release=true";
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        };
        expect(runs({ MESSAGE: "fix(logs): resume (#380)" })).toBe(true);
        expect(runs({ MESSAGE: "chore(release): v0.60.0" })).toBe(false);
        expect(runs({ MESSAGE: "fix: x [skip release] (#5)" })).toBe(false);
        // Only the subject counts: a squash body lists the pull request's own commits.
        expect(runs({ MESSAGE: "fix: x (#5)\n\n* wip [skip release]" })).toBe(true);
        expect(runs({ MESSAGE: "fix: x", AUTO_RELEASE: "false" })).toBe(false);
        expect(runs({ EVENT: "workflow_dispatch", MESSAGE: "" })).toBe(true);
        expect(Object.keys(jobs)).not.toEqual(
            expect.arrayContaining(["release-please", "release-pr", "batch", "health"]),
        );
    });

    it("checks the control plane's health at the end of the ship job", () => {
        const health = jobs.ship.steps.find((step) => step.name === "Check the control plane's health").run;
        expect(health).toContain("sleep 30");
        expect(health).toContain("http://127.0.0.1:3850/api/health");
        expect(health).toContain('"$PUBLIC_URL/api/health"');
        expect(health).not.toContain("/api/server/health");
    });
});

describe("the previous release's image", () => {
    const release = parse(read(".github/workflows/build-release.yml"));
    const step = (job, name) => release.jobs[job].steps.find((candidate) => candidate.name === name);
    // Runs a step's script with fake gh and docker: gh answers from FIXTURES with its own --jq applied, and docker
    // knows only the images in IMAGES.
    const runStep = (script, env) => {
        const directory = mkdtempSync(path.join(os.tmpdir(), "fastploy-previous-"));
        try {
            writeFileSync(
                path.join(directory, "gh"),
                `#!/usr/bin/env bash
case "$1 $2" in
  "release view") echo '{"tagName":"v0.59.0"}' | jq -r "\${@: -1}" ;;
  "release list") echo "$RELEASES" | jq -r "\${@: -1}" ;;
  *) echo 0123456789abcdef ;;
esac
`,
                { mode: 0o755 },
            );
            writeFileSync(
                path.join(directory, "docker"),
                `#!/usr/bin/env bash
[ "$1 $2" = "manifest inspect" ] && grep -qx "$3" <<<"$IMAGES"
`,
                { mode: 0o755 },
            );
            const output = path.join(directory, "output");
            writeFileSync(output, "");
            const stdout = execFileSync("bash", ["-c", script], {
                cwd: new URL("..", import.meta.url).pathname,
                env: {
                    ...process.env,
                    PATH: `${directory}:${process.env.PATH}`,
                    GITHUB_OUTPUT: output,
                    ...env,
                },
                encoding: "utf8",
            });
            return { stdout, output: readFileSync(output, "utf8") };
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    };
    const releases = (...tags) => JSON.stringify(tags.map((tagName) => ({ tagName })));

    it("offers the newest earlier releases, newest first", () => {
        const { output } = runStep(step("prepare", "Find the release").run, {
            CREATED: "v0.59.0",
            GH_REPO: "Fastploy/fastploy",
            RELEASES: releases("v0.59.0", "v0.58.1", "v0.58.0", "v0.57.0", "v0.56.0", "v0.55.0", "v0.54.0"),
        });
        expect(output).toContain("previous=0.58.1 0.58.0 0.57.0 0.56.0 0.55.0\n");
    });

    it("migrates from the newest earlier release whose image was built, since one whose build failed never shipped", () => {
        const pick = step("build", "Pick the previous release's image");
        expect(pick.env.PREVIOUS).toBe(`\${{ needs.prepare.outputs.previous }}`);
        const check = step("build", "Check the image starts and migrates the previous release's database");
        expect(check.env.FP_TEST_PREVIOUS_IMAGE).toBe(`\${{ steps.previous.outputs.image }}`);
        const picked = (PREVIOUS, IMAGES) => runStep(pick.run, { PREVIOUS, IMAGES }).output;
        expect(picked("0.58.1 0.58.0", "ghcr.io/fastploy/fastploy:0.58.0")).toBe(
            "image=ghcr.io/fastploy/fastploy:0.58.0\n",
        );
        expect(picked("0.58.1 0.58.0", "ghcr.io/fastploy/fastploy:0.58.1\nghcr.io/fastploy/fastploy:0.58.0")).toBe(
            "image=ghcr.io/fastploy/fastploy:0.58.1\n",
        );
        // The first release has no earlier one to migrate from.
        expect(picked("", "")).toBe("image=\n");
        // Earlier releases that all lack an image mean the registry lost them: stop rather than skip the check.
        expect(() => picked("0.58.1 0.58.0", "")).toThrow();
    });
});

describe("the release push", () => {
    const publish = workflow("build-release.yml").jobs.prepare.steps.find(
        (step) => step.name === "Commit, tag and publish the release",
    ).run;
    const directories = [];
    afterEach(() => {
        for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
    });
    const git = (cwd, ...args) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
            cwd,
            encoding: "utf8",
        }).trim();

    /** A remote with one commit on main, a clone of it with the release's changes, and a fake gh. */
    function setUp() {
        const root = mkdtempSync(path.join(os.tmpdir(), "fastploy-publish-"));
        directories.push(root);
        const [remote, work, bin] = ["remote.git", "work", "bin"].map((name) => path.join(root, name));
        git(root, "init", "-q", "--bare", "-b", "main", remote);
        git(root, "clone", "-q", remote, work);
        git(work, "checkout", "-q", "-b", "main");
        writeFileSync(path.join(work, "package.json"), '{"version":"0.59.0"}\n');
        git(work, "add", ".");
        git(work, "commit", "-qm", "fix: a");
        git(work, "push", "-q", "origin", "main");
        const sha = git(work, "rev-parse", "HEAD");
        execFileSync("mkdir", ["-p", path.join(work, "tools"), bin]);
        writeFileSync(path.join(work, "tools/retry.mjs"), read("tools/retry.mjs"));
        writeFileSync(
            path.join(bin, "gh"),
            `#!/usr/bin/env bash
echo "$*" >>"${root}/gh.log"
case "$1 $2" in
  "api users/"*) echo 42 ;;
  "release view") [ -f "${root}/released" ] ;;
  "release create") touch "${root}/released" ;;
esac
`,
            { mode: 0o755 },
        );
        writeFileSync(path.join(work, "package.json"), '{"version":"0.59.1"}\n');
        const run = () => {
            const output = path.join(root, "output");
            writeFileSync(output, "");
            const result = execFileSync("bash", ["-c", publish], {
                cwd: work,
                encoding: "utf8",
                env: {
                    ...process.env,
                    PATH: `${bin}:${process.env.PATH}`,
                    GITHUB_OUTPUT: output,
                    GITHUB_SHA: sha,
                    REMOTE: remote,
                    APP: "fastploy-release",
                    VERSION: "0.59.1",
                },
            });
            return { stdout: result, output: readFileSync(output, "utf8") };
        };
        const gh = () => readFileSync(path.join(root, "gh.log"), "utf8");
        return { root, remote, work, sha, run, gh };
    }

    it("pushes the release commit and its tag, then creates the release", () => {
        const { remote, sha, run, gh } = setUp();
        expect(run().output).toBe("tag=v0.59.1\n");
        expect(git(remote, "rev-parse", "v0.59.1^")).toBe(sha);
        expect(git(remote, "log", "-1", "--format=%s", "main")).toBe("chore(release): v0.59.1");
        expect(gh()).toContain("release create v0.59.1 --verify-tag");
    });

    it("defers to the newer run when main moved on, and fails when the push is refused anyway", () => {
        const moved = setUp();
        const other = path.join(moved.root, "other");
        git(moved.root, "clone", "-q", moved.remote, other);
        git(other, "commit", "-q", "--allow-empty", "-m", "fix: b");
        git(other, "push", "-q", "origin", "main");
        const deferred = moved.run();
        expect(deferred.stdout).toContain("Release deferred");
        expect(deferred.output).toBe("");
        const refused = setUp();
        writeFileSync(path.join(refused.remote, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        expect(() => refused.run()).toThrow();
    });

    it("only creates the release when an earlier attempt pushed the tag on top of this commit", () => {
        const { remote, work, run, gh } = setUp();
        git(work, "commit", "-qam", "chore(release): v0.59.1");
        git(work, "tag", "v0.59.1");
        git(work, "push", "-q", "--atomic", "origin", "HEAD:main", "refs/tags/v0.59.1");
        const pushed = git(remote, "rev-parse", "main");
        git(work, "reset", "-q", "--hard", "HEAD^");
        git(work, "tag", "-d", "v0.59.1");
        writeFileSync(path.join(work, "package.json"), '{"version":"0.59.1"}\n');
        expect(run().output).toBe("tag=v0.59.1\n");
        expect(git(remote, "rev-parse", "main")).toBe(pushed);
        expect(gh()).toContain("release create v0.59.1");
        expect(gh()).not.toContain("api users/");
    });
});

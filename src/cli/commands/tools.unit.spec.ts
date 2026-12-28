import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { RELEASE_PUBLIC_KEYS } from "../../../integrations/deploy-action/release-signature.mjs";
import {
    DASHBOARD_PROJECT,
    deployedService,
    environment,
    fakeApi,
    LINK,
    run,
    signedReleaseRoutes,
    stackSummary,
    tempFolder,
    tempRepository,
    testContext,
} from "../cli-test.fixture";
import { doctor, installCheck, skillInstall, skillRefresh, skillShow, update } from "./tools";

/** A copy an earlier install left in the npm global folder of a Node version fnm keeps. */
async function oldCopy(home: string, node: string, version: string) {
    const prefix = path.join(home, ".local", "share", "fnm", "node-versions", node, "installation");
    const dir = path.join(prefix, "lib", "node_modules", "fastploy");
    await mkdir(dir, { recursive: true });
    await writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "fastploy", version, homepage: "https://app.fastploy.com" }),
    );
    return dir;
}

const tarball = Buffer.from("tarball");
const sha256 = createHash("sha256").update(tarball).digest("hex");
const release = { version: "9.0.0", sha256, file: `fastploy-9.0.0-${sha256}.tgz` };
const whoami = {
    email: "ada@example.com",
    organization: { id: "org", name: "Acme" },
    organizationRole: "owner",
    key: { role: "DEPLOY", projectIds: [], environmentIds: [] },
};

const readyPlan = { status: "READY", issues: [], services: [], missingSecrets: [], secretSource: "fastploy" };

describe("doctor", () => {
    it("reports each check with its fix, and fails when one fails", async () => {
        const { root } = tempRepository();
        const result = await run(doctor, testContext({ cwd: root }));
        expect(result.exitCode).toBe(1);
        expect(result.data).toMatchObject({
            ok: false,
            checks: [
                { name: "cli", status: "warn" },
                { name: "login", status: "fail", fix: "fastploy login" },
                {
                    name: "repository",
                    status: "warn",
                    message: "acme/shop: this branch is not on GitHub yet.",
                    fix: "git push -u origin HEAD",
                },
                { name: "link", status: "fail", fix: "fastploy link" },
                { name: "file", status: "ok", message: "fastploy.yaml is valid: web." },
                { name: "skill", status: "warn", fix: "fastploy skill install" },
            ],
        });
        expect(result.text).toContain("FAIL  This folder is not linked.\n      Fix: fastploy link");
    });

    it("passes for a linked, logged-in, current repository with the skill", async () => {
        const { root } = tempRepository(LINK);
        const server = fakeApi({
            "GET /cli/latest.json": { ...release, version: "0.0.0", file: `fastploy-0.0.0-${sha256}.tgz` },
            "GET /api/v1/whoami": whoami,
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "POST /api/v1/stacks/stack/plan": readyPlan,
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        await mkdir(path.join(context.home, ".agents", "skills", "fastploy"), { recursive: true });
        await writeFile(
            path.join(context.home, ".agents", "skills", "fastploy", "SKILL.md"),
            "---\nname: fastploy\n---\n",
        );
        const result = await run(doctor, context);
        expect(result.data).toMatchObject({ ok: true });
        expect(result.text).toContain("ok    Production follows acme/shop@main:fastploy.yaml.");
        expect(result.text).toContain("ok    Deploying Production needs nothing first.");

        const moved = fakeApi({
            "GET /api/v1/whoami": whoami,
            "GET /api/v1/environments/environment/stack": stackSummary({
                repository: { owner: "acme", name: "blog", branch: "main", path: "missing.yaml" },
            }),
        });
        const warned = await run(doctor, testContext({ cwd: root, fetch: moved.fetch }));
        expect(warned.data).toMatchObject({
            checks: [
                { name: "cli" },
                { name: "login", status: "ok" },
                { name: "repository" },
                { name: "link", status: "warn" },
                { name: "file", status: "fail", message: "missing.yaml does not exist." },
                { name: "skill" },
                { name: "plan", status: "fail" },
                { name: "deployment", status: "warn", fix: "fastploy deploy" },
                { name: "addresses", status: "ok" },
                { name: "alerts", status: "ok", message: "No service has an open Alert." },
            ],
        });
        const gone = fakeApi({ "GET /api/v1/whoami": whoami });
        const unlinked = await run(doctor, testContext({ cwd: root, fetch: gone.fetch }));
        expect(unlinked.data).toMatchObject({
            checks: [
                {},
                {},
                {},
                {
                    name: "link",
                    status: "fail",
                    message:
                        "The Environment this folder is linked to no longer exists, or your group does not cover its Project. Run fastploy link, with --create to make it again, or ask an admin for the Project.",
                },
                {},
                {},
            ],
        });
    });

    it("checks the Environment: what deploying would run into, its latest deployment, its addresses and Alerts", async () => {
        const { root } = tempRepository(LINK);
        const failed = {
            id: "run",
            stackId: "stack",
            status: "ERROR",
            trigger: "GITHUB",
            commitSha: "a".repeat(40),
            errorMessage: null,
            createdAt: new Date().toISOString(),
            finishedAt: null,
            replacedBy: null,
            services: [deployedService({ status: "ERROR", errorMessage: "The build failed.", addresses: [] })],
        };
        const server = fakeApi({
            "GET /api/v1/whoami": whoami,
            "GET /api/v1/environments/environment/stack": stackSummary({
                latestDeployment: failed,
                services: [
                    {
                        name: "web",
                        appId: "app-web",
                        appType: "APP",
                        urls: [],
                        addresses: [
                            {
                                url: "https://shop.example.com",
                                status: "PENDING_DNS",
                                message: "Add a CNAME record.",
                                pending: false,
                            },
                            {
                                url: "tcp://198.51.100.1:30881",
                                status: "BLOCKED",
                                message:
                                    "Port 30881 is blocked before it reaches the Server, almost always by the hosting provider's firewall. Open it there.",
                                pending: false,
                            },
                            { url: "udp://198.51.100.1:30881", status: "ACTIVE", message: null, pending: false },
                        ],
                        alerts: [
                            {
                                kind: "APP_MEMORY_HIGH",
                                detail: "Memory averaged 95% of its 512 MB limit over the last 5 minutes.",
                                openedAt: new Date().toISOString(),
                            },
                            {
                                kind: "REPLICA_CRASH_LOOP",
                                detail: "A Replica keeps restarting.",
                                openedAt: new Date().toISOString(),
                            },
                            {
                                kind: "DEPLOYMENT_FAILED",
                                detail: "The build failed.",
                                openedAt: new Date().toISOString(),
                            },
                            {
                                kind: "CRON_JOB_FAILED",
                                detail: "The latest run of nightly-report ended and failed because it ran out of memory.",
                                openedAt: new Date().toISOString(),
                            },
                        ],
                    },
                ],
            }),
            "POST /api/v1/stacks/stack/plan": {
                ...readyPlan,
                services: [
                    { service: "worker", action: "blocked", changes: [], reason: "Volumes cannot shrink." },
                    { service: "web", action: "update", changes: [], warning: "ghcr.io could not be reached." },
                ],
                missingSecrets: [{ service: "web", names: ["STRIPE_KEY"] }],
            },
            "GET /api/v1/environments?projectId=project": [environment()],
        });
        const context = testContext({ cwd: root, fetch: server.fetch });
        const result = await run(doctor, context);
        expect(result.exitCode).toBe(1);
        expect((result.data as { checks: object[] }).checks.slice(6)).toEqual([
            {
                name: "plan",
                status: "fail",
                message: "worker: Volumes cannot shrink.",
                fix: "Change fastploy.yaml back, or ask a person",
            },
            { name: "plan", status: "warn", message: "web: ghcr.io could not be reached." },
            {
                name: "secrets",
                status: "fail",
                message: "web has no value for STRIPE_KEY.",
                fix: "fastploy env request STRIPE_KEY --service web",
            },
            {
                name: "deployment",
                status: "fail",
                message: "The latest deployment, of aaaaaaa, failed: The build failed.",
                fix: "fastploy logs web --deployment",
            },
            {
                name: "addresses",
                status: "warn",
                message: "https://shop.example.com is not live yet: Add a CNAME record.",
            },
            {
                name: "addresses",
                status: "warn",
                message:
                    "tcp://198.51.100.1:30881: Port 30881 is blocked before it reaches the Server, almost always by the hosting provider's firewall. Open it there.",
                fix: "Allow TCP 30881 from anywhere in the hosting provider's firewall",
            },
            {
                name: "alerts",
                status: "warn",
                message: "web: Memory averaged 95% of its 512 MB limit over the last 5 minutes.",
                fix: "fastploy metrics web",
            },
            { name: "alerts", status: "warn", message: "web: A Replica keeps restarting.", fix: "fastploy logs web" },
            {
                name: "alerts",
                status: "warn",
                message: "web: The build failed.",
                fix: "fastploy logs web --deployment",
            },
            {
                name: "alerts",
                status: "warn",
                message: "web: The latest run of nightly-report ended and failed because it ran out of memory.",
                fix: "fastploy cron runs web",
            },
        ]);

        const other = await run(doctor, context, "--environment", "staging");
        expect((other.data as { checks: object[] }).checks.at(-1)).toMatchObject({
            name: "environment",
            status: "fail",
            message: "No Environment named staging. Choose one of: Production.",
        });
    });

    it("passes for a folder linked without a repository, whose Environment follows no file", async () => {
        const server = fakeApi({ ...DASHBOARD_PROJECT, "GET /api/v1/whoami": whoami });
        const result = await run(doctor, testContext({ cwd: tempFolder(LINK), fetch: server.fetch }));
        expect(result.data).toMatchObject({
            ok: true,
            checks: [
                { name: "cli" },
                { name: "login", status: "ok" },
                {
                    name: "link",
                    status: "ok",
                    message: "Linked to Production, which does not follow a fastploy.yaml.",
                },
                { name: "skill" },
            ],
        });
    });

    it("checks an Environment named with --project from a folder that is not linked, and nothing about the folder", async () => {
        const named = ["--project", "Shop", "--environment", "production"];
        const cwd = tempFolder();
        const server = fakeApi({
            ...DASHBOARD_PROJECT,
            "GET /api/v1/whoami": whoami,
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "POST /api/v1/stacks/stack/plan": readyPlan,
        });
        const result = await run(doctor, testContext({ cwd, fetch: server.fetch }), ...named);
        expect(result.exitCode).toBe(0);
        expect(result.data).toMatchObject({
            ok: true,
            checks: [
                { name: "cli" },
                { name: "login" },
                { name: "skill" },
                { name: "plan", status: "ok" },
                { name: "deployment", fix: "fastploy deploy --project Shop --environment production" },
                { name: "addresses" },
                { name: "alerts" },
            ],
        });

        const withoutFile = fakeApi({ ...DASHBOARD_PROJECT, "GET /api/v1/whoami": whoami });
        const plain = await run(doctor, testContext({ cwd, fetch: withoutFile.fetch }), ...named);
        expect(plain.data).toMatchObject({
            ok: true,
            checks: [{}, {}, {}, { name: "environment", status: "ok", message: expect.stringMatching(/^Production /) }],
        });
    });

    it("skips the plan with a warning for a login that may only read", async () => {
        const { root } = tempRepository(LINK);
        const server = fakeApi({
            "GET /api/v1/whoami": { ...whoami, key: { ...whoami.key, role: "READ" } },
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "POST /api/v1/stacks/stack/plan": () =>
                Response.json({ detail: "This API key can only read." }, { status: 403 }),
        });
        const result = await run(doctor, testContext({ cwd: root, fetch: server.fetch }));
        expect(result.exitCode).toBe(0);
        expect(result.text).toContain(
            "warn  Skipped planning Production, which needs deploy access: This API key can only read.",
        );
    });

    it("warns about an outdated CLI and an invalid file", async () => {
        const { root } = tempRepository();
        await writeFile(path.join(root, "fastploy.yaml"), "version: 2\n");
        const server = fakeApi({ "GET /cli/latest.json": release });
        const result = await run(doctor, testContext({ cwd: root, fetch: server.fetch, env: { FASTPLOY_TOKEN: "x" } }));
        expect(result.data).toMatchObject({
            checks: [
                { name: "cli", status: "warn", fix: "fastploy update" },
                { name: "login", fix: "Replace FASTPLOY_TOKEN" },
                {},
                {},
                { name: "file", status: "fail", fix: "fastploy validate" },
                {},
            ],
        });
    });
});

describe("doctor's repository check", () => {
    type Checks = { checks: { name: string }[] };
    const repositoryCheck = async (cwd: string) =>
        ((await run(doctor, testContext({ cwd }))).data as Checks).checks.find(({ name }) => name === "repository");

    it("says what is not committed or pushed, since Fastploy deploys what GitHub has", async () => {
        const { root, git } = tempRepository();
        git("update-ref", "refs/remotes/origin/main", "HEAD");
        git("branch", "--set-upstream-to=origin/main");
        expect(await repositoryCheck(root)).toEqual({
            name: "repository",
            status: "ok",
            message: "acme/shop: everything is committed and pushed.",
        });

        await writeFile(path.join(root, "fastploy.yaml"), "version: 1\nservices:\n  web: { port: 8080 }\n");
        git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "port");
        await writeFile(path.join(root, "server.js"), "");
        await writeFile(path.join(root, "fastploy.yaml"), "version: 1\nservices:\n  web: { port: 9090 }\n");
        expect(await repositoryCheck(root)).toEqual({
            name: "repository",
            status: "warn",
            message: "acme/shop: 2 changed files not committed, 1 commit not pushed; Fastploy deploys what GitHub has.",
            fix: "Commit and push",
        });
    });

    it("fails without a GitHub remote, which a fastploy.yaml deploys from", async () => {
        const { root, git } = tempRepository();
        git("remote", "remove", "origin");
        expect(await repositoryCheck(root)).toEqual({
            name: "repository",
            status: "fail",
            message: "This checkout has no GitHub remote named origin; Fastploy deploys a fastploy.yaml from GitHub.",
            fix: "Create the repository on GitHub, add it as origin, and push; without a fastploy.yaml, only fastploy link",
        });
    });
});

describe("skill and update commands", () => {
    it("installs, shows and refreshes the skill", async () => {
        const context = testContext();
        const installed = await run(skillInstall, context, "--agent", "claude-code", "--dry-run");
        expect(installed.text).toMatch(/^Would install:\n {2}written/);
        const done = await run(skillInstall, context, "--agent", "claude-code");
        expect(done.text).toContain("Installed the fastploy skill for Claude Code:");
        const { root } = tempRepository();
        const project = await run(skillInstall, { ...context, cwd: root }, "--agent", "cursor", "--project");
        expect(project.data).toMatchObject({ scope: "project", agents: ["cursor"] });
        expect((await run(skillShow, context)).text).toContain("name: fastploy");
        expect((await run(skillRefresh, context)).text).toBe("The installed skill is current.");
    });

    it("checks for, installs and reports an update, and removes older copies", async () => {
        const exec = vi.fn(() => 0);
        const server = fakeApi({
            ...signedReleaseRoutes(release),
            [`GET /cli/${release.file}`]: () => new Response(tarball),
        });
        const context = testContext({ fetch: server.fetch, exec, env: { SHELL: "/bin/zsh" } });
        const old = await oldCopy(context.home, "v26.9.0", "0.32.2");
        const checked = await run(update, context, "--check");
        expect(checked.data).toMatchObject({
            latest: "9.0.0",
            updateAvailable: true,
            oldCopies: [{ dir: old, version: "0.32.2" }],
        });
        expect(checked.text).toBe(
            `Fastploy CLI 9.0.0 is available (this is 0.0.0-dev). Run fastploy update.\nfastploy update removes older copies: 0.32.2 (${old}).`,
        );

        const updated = await run(update, context);
        const bin = path.join(context.home, ".fastploy", "bin");
        expect(updated.text).toBe(
            [
                `Installed the Fastploy CLI 9.0.0 in ${bin}. Your login and links are unchanged.`,
                `Removed older copies of the CLI: 0.32.2 (${old}).`,
                `Added ${bin} to PATH in ${path.join(context.home, ".zshrc")}; open a new terminal to use it.`,
            ].join("\n"),
        );
        expect(updated.data).toMatchObject({ updated: true, removed: [{ version: "0.32.2" }], onPath: false });
        // The skill refreshes with the copy just installed, not whichever fastploy PATH finds first.
        expect(exec).toHaveBeenLastCalledWith(path.join(bin, "fastploy"), ["skill", "refresh"]);
        expect(existsSync(old)).toBe(false);

        const refreshFails = (command: string) => (command === "npm.cmd" ? 0 : 1);
        const stale = await run(update, testContext({ fetch: server.fetch, exec: refreshFails, platform: "win32" }));
        expect(stale.text).toContain("Run fastploy skill refresh to update the skill.");
        expect(stale.text).toContain("to PATH: ");

        const current = fakeApi({
            ...signedReleaseRoutes({ ...release, version: "0.0.0", file: `fastploy-0.0.0-${sha256}.tgz` }),
            [`GET /cli/fastploy-0.0.0-${sha256}.tgz`]: () => new Response(tarball),
        });
        const onPathAlready = testContext({ fetch: current.fetch, exec });
        const upToDate = await run(update, {
            ...onPathAlready,
            env: { PATH: path.join(onPathAlready.home, ".fastploy", "bin") },
        });
        expect(upToDate.text).toBe("Fastploy CLI 0.0.0-dev is up to date.");
        expect(upToDate.data).toMatchObject({ updated: false, removed: [] });

        // A copy in a Node version's global folder moves to the CLI's own directory even when it is current.
        const moving = testContext({ fetch: current.fetch, exec, cliDir: "/usr/lib/node_modules/fastploy" });
        expect((await run(update, moving)).data).toMatchObject({ updated: true });
        const unsigned = fakeApi({ "GET /cli/latest.json": release });
        await expect(run(update, testContext({ fetch: unsigned.fetch, exec }))).rejects.toThrow(
            "not signed with Fastploy's release key",
        );
    });

    it("never installs an older signed release, whatever version the unsigned manifest claims", async () => {
        const exec = vi.fn(() => 0);
        const older = { ...release, version: "0.1.0", file: `fastploy-0.1.0-${sha256}.tgz` };
        vi.stubEnv("FASTPLOY_CLI_VERSION", "0.5.0");
        vi.resetModules();
        const trusted = await import("../../../integrations/deploy-action/release-signature.mjs");
        trusted.RELEASE_PUBLIC_KEYS.push(...RELEASE_PUBLIC_KEYS.slice(-1));
        const released = await import("./tools");
        const signed = signedReleaseRoutes(older);
        let reads = 0;
        const replayed = fakeApi({
            ...signed,
            "GET /cli/latest.json": () => (reads++ === 0 ? Response.json(release) : signed["GET /cli/latest.json"]()),
            [`GET /cli/${older.file}`]: () => new Response(tarball),
        });
        await expect(run(released.update, testContext({ fetch: replayed.fetch, exec }))).rejects.toMatchObject({
            code: "older_release",
            message: expect.stringContaining("is 0.1.0, which is not newer than this CLI 0.5.0"),
        });

        const offered = fakeApi({ ...signed, [`GET /cli/${older.file}`]: () => new Response(tarball) });
        const moving = testContext({ fetch: offered.fetch, exec, cliDir: "/usr/lib/node_modules/fastploy" });
        await expect(run(released.update, moving)).rejects.toMatchObject({ code: "older_release" });
        expect(exec).not.toHaveBeenCalled();
    });

    it("checks where the CLI is installed: its own directory, on PATH, without older copies", async () => {
        const context = testContext();
        const bin = path.join(context.home, ".fastploy", "bin");
        expect(await installCheck({ ...context, env: { PATH: bin } })).toEqual({
            name: "install",
            status: "ok",
            message: `The CLI is installed in ${bin}, its only copy.`,
        });
        expect(await installCheck(context)).toMatchObject({ status: "warn", message: `${bin} is not on PATH.` });
        const old = await oldCopy(context.home, "v24.21.0", "0.21.4");
        expect(await installCheck(context)).toMatchObject({
            status: "warn",
            message: `Older copies of the CLI remain: 0.21.4 (${old}). A terminal with another Node.js version may run one.`,
            fix: "fastploy update",
        });
        expect(await installCheck({ ...context, cliDir: old })).toMatchObject({
            status: "warn",
            message: `This CLI runs from ${old}, a global folder of one Node.js version, so each Node.js version keeps its own copy.`,
        });
    });

    it("warns when the installed skill is not the one this CLI ships", async () => {
        const { root } = tempRepository(LINK);
        const context = testContext({ cwd: root });
        await run(skillInstall, context, "--agent", "claude-code");
        const fresh = await run(doctor, context);
        expect(fresh.text).toContain("ok    The Fastploy skill is installed and current.");
        await writeFile(
            path.join(context.home, ".agents", "skills", "fastploy", "SKILL.md"),
            "---\nname: fastploy\n---\nOld\n",
        );
        const stale = await run(doctor, context);
        expect((stale.data as { checks: { name: string }[] }).checks.find(({ name }) => name === "skill")).toEqual({
            name: "skill",
            status: "warn",
            message: `The Fastploy skill in ${path.join(context.home, ".agents", "skills", "fastploy")} is not the one this CLI ships, so agents miss what changed.`,
            fix: "fastploy skill refresh",
        });
    });
});

import { environment, fakeApi, LINK, run, stackSummary, tempRepository, testContext } from "../cli-test.fixture";
import { deployHook, restart, rollback } from "./service";

const deployment = (deploymentId: string, status: string, gitCommit?: string) => ({
    deploymentId,
    appId: "app-web",
    status,
    gitCommit,
    createdAt: "2026-09-28T10:00:00.000Z",
});

/** What `GET /apps/:appId/deploy/:deploymentId/logs` answers, with the 30 lines the CLI asks for. */
const deploymentLogs = (deploymentId: string, logs: string) => ({
    appId: "app-web",
    deploymentId,
    tailLines: 30,
    logs,
});

/** Newest first: a rollout that never became ready, the Deployment still serving, and an older one. */
const HISTORY = [
    deployment("bad", "DEPLOYING", "ccccccc111"),
    deployment("serving", "DEPLOYED", "bbbbbbb222"),
    deployment("failed-build", "ERROR", "aaaaaaa000"),
    deployment("older", "SHUTDOWN", "aaaaaaa333"),
];

function setup(routes: Record<string, unknown>) {
    const repository = tempRepository(LINK);
    const server = fakeApi({
        "GET /api/v1/environments/environment/stack": stackSummary(),
        "GET /api/v1/apps/app-web/deploy": HISTORY,
        ...routes,
    });
    return { server, context: testContext({ cwd: repository.root, fetch: server.fetch }) };
}

const sha = (letter: string) => letter.repeat(40);
const release = (id: string, status: string, commitSha: string) => ({
    id,
    stackId: "stack",
    status,
    trigger: "GITHUB",
    commitSha,
    errorMessage: null,
    createdAt: "2026-09-28T10:00:00.000Z",
    finishedAt: "2026-09-28T10:05:00.000Z",
    services: [],
    replacedBy: null,
});
/** Newest first: what runs now, a failed deployment, the same commit again, and two earlier ones. */
const RELEASES = [
    release("now", "DEPLOYED", sha("c")),
    release("broken", "ERROR", sha("d")),
    release("restart", "DEPLOYED", sha("c")),
    release("before", "DEPLOYED", sha("b")),
    release("oldest", "DEPLOYED", sha("a")),
];
const readyPlan = {
    id: "plan",
    stackId: "stack",
    environmentId: "environment",
    commitSha: sha("b"),
    status: "READY",
    issues: [],
    services: [{ service: "web", action: "update", changes: ["image ghcr.io/acme/web:2 → ghcr.io/acme/web:1"] }],
    missingSecrets: [],
    secretSource: "fastploy",
    createdAt: "2026-09-28T10:00:00.000Z",
};

describe("rollback of the Environment", () => {
    it("deploys the commit and images of the newest earlier deployment of another commit", async () => {
        const { server, context } = setup({
            "GET /api/v1/stacks/stack/deployments?limit=50": RELEASES,
            "POST /api/v1/stacks/stack/plan": readyPlan,
            "POST /api/v1/plans/plan/apply": { stackDeploymentId: "back", waitingForSecrets: false, changed: ["web"] },
            "GET /api/v1/stack-deployments/back": release("back", "DEPLOYED", sha("b")),
        });

        const result = await run(rollback, context, "--yes");

        expect(result.exitCode).toBe(0);
        expect(result.text).toBe("Deployed bbbbbbb to Production.");
        expect(context.logs[0]).toBe("Rolling Production back to bbbbbbb.");
        expect(server.calls.find(({ path }) => path.endsWith("/plan"))?.body).toEqual({
            release: { stackDeploymentId: "before" },
        });
        expect(server.calls.find(({ path }) => path.endsWith("/apply"))?.body).toMatchObject({ reason: "rollback" });
    });

    it("goes back to a deployment by commit or ID, and names it with --dry-run", async () => {
        const { server, context } = setup({ "GET /api/v1/stacks/stack/deployments?limit=50": RELEASES });

        const named = await run(rollback, context, "--to", "aaaaaaa", "--dry-run");
        expect(named.data).toEqual({ environment: "Production", rollBackTo: "oldest", commit: sha("a") });
        expect(named.text).toBe("fastploy rollback would deploy aaaaaaa to Production again.");
        expect((await run(rollback, context, "--to", "before", "--dry-run")).data).toMatchObject({
            rollBackTo: "before",
        });
        // The same commit as now, with the images it ran then.
        expect((await run(rollback, context, "--to", "restart", "--dry-run")).data).toMatchObject({
            rollBackTo: "restart",
        });
        await expect(run(rollback, context, "--to", "now", "--dry-run")).rejects.toMatchObject({ code: "not_found" });
        expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
    });

    it("names the choices when nothing matches, and says when there is nothing to go back to", async () => {
        const { context } = setup({ "GET /api/v1/stacks/stack/deployments?limit=50": RELEASES });
        await expect(run(rollback, context, "--to", "deadbeef")).rejects.toMatchObject({
            message: "No earlier deployment of Production matches deadbeef. Choose one of: bbbbbbb, aaaaaaa.",
            details: { choices: [{ id: "before" }, { id: "oldest" }] },
        });
        const fresh = setup({ "GET /api/v1/stacks/stack/deployments?limit=50": [RELEASES[0], RELEASES[2]] });
        await expect(run(rollback, fresh.context)).rejects.toThrow(
            "Every earlier deployment of Production is of the commit that runs now. Choose one by its ID with --to: restart.",
        );
        const first = setup({ "GET /api/v1/stacks/stack/deployments?limit=50": [RELEASES[0]] });
        await expect(run(rollback, first.context)).rejects.toThrow(
            "Production has no earlier deployment to roll back to.",
        );
    });
});

describe("rollback", () => {
    it("goes back to the Deployment before the latest and waits until it runs", async () => {
        let polls = 0;
        const { server, context } = setup({
            "POST /api/v1/apps/app-web/deploy/serving/rollback": { deploymentId: "new", status: "PENDING" },
            "GET /api/v1/apps/app-web/deploy/new": () => deployment("new", ++polls > 1 ? "DEPLOYED" : "DEPLOYING"),
        });

        const result = await run(rollback, context, "web");

        expect(result.text).toBe("web runs bbbbbbb from 28 Sep 2026, 10:00 UTC again.");
        expect(result.data).toEqual({
            service: "web",
            deploymentId: "new",
            rolledBackTo: "serving",
            commit: "bbbbbbb222",
            status: "DEPLOYED",
        });
        expect(result.exitCode).toBeUndefined();
        expect(server.calls.filter(({ path }) => path === "/api/v1/apps/app-web/deploy/new")).toHaveLength(2);
    });

    it("waits through a short 404 right after the rollback started, but not a lasting one", async () => {
        let polls = 0;
        const { context } = setup({
            "POST /api/v1/apps/app-web/deploy/serving/rollback": { deploymentId: "new", status: "PENDING" },
            "GET /api/v1/apps/app-web/deploy/new": () =>
                ++polls < 3
                    ? Response.json(
                          { title: "Not Found", detail: "The requested resource was not found." },
                          { status: 404 },
                      )
                    : deployment("new", "DEPLOYED"),
        });

        expect((await run(rollback, context, "web")).data).toMatchObject({ status: "DEPLOYED" });
        expect(polls).toBe(3);

        const gone = setup({
            "POST /api/v1/apps/app-web/deploy/serving/rollback": { deploymentId: "new", status: "PENDING" },
        });
        await expect(run(rollback, gone.context, "web")).rejects.toMatchObject({ code: "not_found" });
    });

    it("picks an earlier Deployment by commit, and returns at once with --no-wait", async () => {
        const { server, context } = setup({
            "POST /api/v1/apps/app-web/deploy/older/rollback": { deploymentId: "new", status: "PENDING" },
        });

        const result = await run(rollback, context, "web", "--to", "aaaaaaa", "--no-wait");

        expect(result.text).toBe("Rolling web back to aaaaaaa from 28 Sep 2026, 10:00 UTC: new.");
        expect(server.calls.map(({ method, path }) => `${method} ${path}`)).toContain(
            "POST /api/v1/apps/app-web/deploy/older/rollback",
        );
    });

    it("names the Deployment it would go back to with --dry-run, and changes nothing", async () => {
        const { server, context } = setup({});

        const result = await run(rollback, context, "web", "--dry-run");

        expect(result.data).toEqual({ service: "web", rollBackTo: "serving", commit: "bbbbbbb222" });
        expect(result.text).toBe("fastploy rollback web would deploy bbbbbbb from 28 Sep 2026, 10:00 UTC again.");
        expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
    });

    it("fails with the reason and the end of the deployment log when the rollback does not run", async () => {
        const reason = "The image ghcr.io/acme/web:1 does not exist. Check its name and tag.";
        const { context } = setup({
            "POST /api/v1/apps/app-web/deploy/serving/rollback": { deploymentId: "new", status: "PENDING" },
            "GET /api/v1/apps/app-web/deploy/new": { ...deployment("new", "ERROR"), errorMessage: reason },
            "GET /api/v1/apps/app-web/deploy/new/logs": deploymentLogs("new", "pulling\nImagePullBackOff\n"),
        });

        const result = await run(rollback, context, "web");

        expect(result.exitCode).toBe(1);
        expect(result.data).toMatchObject({
            status: "ERROR",
            errorMessage: reason,
            log: ["pulling", "ImagePullBackOff"],
        });
        expect(result.text).toBe(`The rollback of web failed: ${reason}\npulling\nImagePullBackOff\n`);

        const unexplained = setup({
            "POST /api/v1/apps/app-web/deploy/serving/rollback": { deploymentId: "new", status: "PENDING" },
            "GET /api/v1/apps/app-web/deploy/new": deployment("new", "ERROR"),
            "GET /api/v1/apps/app-web/deploy/new/logs": deploymentLogs("new", ""),
        });
        expect((await run(rollback, unexplained.context, "web")).text).toBe("The rollback of web failed.\n");
    });

    it("goes back to an image by its tag, and names Deployments by their image", async () => {
        const image = (deploymentId: string, status: string, tag: string) => ({
            ...deployment(deploymentId, status, "fffffff999"),
            image: `ghcr.io/acme/web:${tag}`,
        });
        const { server, context } = setup({
            "GET /api/v1/apps/app-web/deploy": [
                image("latest", "DEPLOYED", "v3"),
                image("second", "SHUTDOWN", "v2"),
                image("first", "SHUTDOWN", "v1"),
            ],
            "POST /api/v1/apps/app-web/deploy/first/rollback": { deploymentId: "new", status: "PENDING" },
        });

        const dry = await run(rollback, context, "web", "--dry-run");
        expect(dry.text).toBe(
            "fastploy rollback web would deploy ghcr.io/acme/web:v2 from 28 Sep 2026, 10:00 UTC again.",
        );
        const result = await run(rollback, context, "web", "--to", "v1", "--no-wait");

        expect(result.text).toBe("Rolling web back to ghcr.io/acme/web:v1 from 28 Sep 2026, 10:00 UTC: new.");
        expect(result.data).toMatchObject({ rolledBackTo: "first", image: "ghcr.io/acme/web:v1" });
        expect(server.calls.map(({ method, path }) => `${method} ${path}`)).toContain(
            "POST /api/v1/apps/app-web/deploy/first/rollback",
        );
    });

    it("names the choices when nothing matches --to, and says when there is nothing to go back to", async () => {
        const { context } = setup({});
        await expect(run(rollback, context, "web", "--to", "zzz")).rejects.toMatchObject({
            code: "not_found",
            details: {
                choices: [
                    {
                        deploymentId: "serving",
                        gitCommit: "bbbbbbb222",
                        createdAt: new Date("2026-09-28T10:00:00.000Z"),
                    },
                    { deploymentId: "older", gitCommit: "aaaaaaa333", createdAt: new Date("2026-09-28T10:00:00.000Z") },
                ],
            },
        });

        const first = setup({ "GET /api/v1/apps/app-web/deploy": [deployment("only", "DEPLOYED")] });
        await expect(run(rollback, first.context, "web")).rejects.toThrow(
            "web has no earlier Deployment to roll back to.",
        );
    });

    it("never goes back to the running Deployment, which a restart lists again under the same ID", async () => {
        const restarted = [
            deployment("running", "DEPLOYED", "bbbbbbb222"),
            deployment("running", "SHUTDOWN", "bbbbbbb222"),
            deployment("older", "SHUTDOWN", "aaaaaaa333"),
            deployment("older", "SHUTDOWN", "aaaaaaa333"),
        ];
        const { context } = setup({ "GET /api/v1/apps/app-web/deploy": restarted });

        expect((await run(rollback, context, "web", "--dry-run")).data).toMatchObject({ rollBackTo: "older" });
        await expect(run(rollback, context, "web", "--to", "zzz")).rejects.toMatchObject({
            details: { choices: [{ deploymentId: "older" }] },
        });

        const once = setup({ "GET /api/v1/apps/app-web/deploy": restarted.slice(0, 2) });
        await expect(run(rollback, once.context, "web")).rejects.toThrow(
            "web has no earlier Deployment to roll back to.",
        );
    });

    it("stops waiting after --timeout minutes", async () => {
        const { context } = setup({
            "POST /api/v1/apps/app-web/deploy/serving/rollback": { deploymentId: "new", status: "PENDING" },
            "GET /api/v1/apps/app-web/deploy/new": deployment("new", "DEPLOYING"),
        });
        await expect(run(rollback, context, "web", "--timeout", "1")).rejects.toMatchObject({ code: "timeout" });
        await expect(run(rollback, context, "web", "--timeout", "soon")).rejects.toThrow(
            "--timeout takes a number of minutes.",
        );
    });
});

describe("restart", () => {
    it("restarts a service and waits until it runs again", async () => {
        let polls = 0;
        const { server, context } = setup({
            "POST /api/v1/apps/app-web/restart": { deploymentId: "serving" },
            "GET /api/v1/apps/app-web/deploy/serving": () =>
                deployment("serving", ++polls > 1 ? "DEPLOYED" : "DEPLOYING"),
        });

        const result = await run(restart, context, "web");

        expect(result).toEqual({
            data: { service: "web", deploymentId: "serving", status: "DEPLOYED" },
            text: "web runs again.",
        });
        expect(server.calls.filter(({ path }) => path === "/api/v1/apps/app-web/deploy/serving")).toHaveLength(2);
    });

    it("returns once the restart has begun with --no-wait, naming the log command for the Environment", async () => {
        const { server, context } = setup({ "POST /api/v1/apps/app-web/restart": { deploymentId: "serving" } });

        const result = await run(restart, context, "web", "--no-wait");

        expect(result).toEqual({
            data: { service: "web", deploymentId: "serving" },
            text: "Restarting web. fastploy logs web --deployment shows how the new replicas start.",
        });
        expect(server.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/v1/apps/app-web/restart" });

        const staging = fakeApi({
            "GET /api/v1/environments?projectId=project": [
                environment({ id: "env-staging", name: "Staging", slug: "staging", type: "STAGING" }),
            ],
            "GET /api/v1/environments/env-staging/stack": stackSummary({
                id: "stack-staging",
                environment: { name: "Staging", slug: "staging", type: "STAGING" },
            }),
            "POST /api/v1/apps/app-web/restart": { deploymentId: "serving" },
        });
        const other = await run(
            restart,
            { ...context, fetch: staging.fetch },
            "web",
            "--environment",
            "staging",
            "--no-wait",
        );
        expect(other.text).toBe(
            "Restarting web. fastploy logs web --deployment --environment staging shows how the new replicas start.",
        );
    });

    it("fails with the reason the rollout found and the end of the log when the replicas cannot start", async () => {
        const reason = "A Replica stopped with exit code 1 and keeps restarting. Check the App's logs.";
        const { context } = setup({
            "POST /api/v1/apps/app-web/restart": { deploymentId: "serving" },
            "GET /api/v1/apps/app-web/deploy/serving": {
                ...deployment("serving", "ERROR"),
                errorMessage: reason,
                failedStage: "ROLLOUT",
            },
            "GET /api/v1/apps/app-web/deploy/serving/logs": deploymentLogs(
                "serving",
                "Error: DATABASE_URL is not set\n",
            ),
        });

        const result = await run(restart, context, "web");

        // Replicas that never became ready exit 6, as from fastploy deploy.
        expect(result.exitCode).toBe(6);
        expect(result.data).toMatchObject({
            status: "ERROR",
            errorMessage: reason,
            log: ["Error: DATABASE_URL is not set"],
        });
        expect(result.text).toBe(`The restart of web failed: ${reason}\nError: DATABASE_URL is not set\n`);
    });

    it("says a stopped service started nothing, and stops waiting after --timeout minutes", async () => {
        const stopped = setup({
            "POST /api/v1/apps/app-web/restart": { deploymentId: "serving" },
            "GET /api/v1/apps/app-web/deploy/serving": deployment("serving", "SHUTDOWN"),
        });
        const result = await run(restart, stopped.context, "web");
        expect(result.exitCode).toBe(1);
        expect(result.text).toBe("web is stopped, so the restart started no replicas. Start it in the dashboard.");

        const slow = setup({
            "POST /api/v1/apps/app-web/restart": { deploymentId: "serving" },
            "GET /api/v1/apps/app-web/deploy/serving": deployment("serving", "DEPLOYING"),
        });
        await expect(run(restart, slow.context, "web", "--timeout", "1")).rejects.toMatchObject({
            code: "timeout",
            message:
                "The restart of web did not finish within 1 minutes. Follow it with fastploy logs web --deployment.",
        });
    });
});

describe("deploy-hook", () => {
    const HOOK_URL = "https://app.fastploy.test/api/v1/deploy-hook?id=hook-1";

    it.each([
        [
            false,
            "fastploy deploy-hook web --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB",
            "web has no Deploy hook URL yet. Make one and store it as a CI secret without printing it: fastploy deploy-hook web --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB",
        ],
        [
            true,
            "fastploy deploy-hook web --rotate --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB",
            "web has a Deploy hook URL. Fastploy shows a URL only when it makes it; to store a new one as a CI secret, which stops the current one: fastploy deploy-hook web --rotate --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB",
        ],
    ])("without --print only says whether a URL exists (%s) and names the pipe", async (exists, store, text) => {
        const { server, context } = setup({ "GET /api/v1/apps/app-web/deploy-hook": { exists } });

        const result = await run(deployHook, context, "web", "--json");

        expect(result).toEqual({ data: { service: "web", exists, store }, text });
        expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
    });

    it("prints only a new URL with --print, for a pipe, and never with --json", async () => {
        const { context } = setup({ "POST /api/v1/apps/app-web/deploy-hook": { url: HOOK_URL, created: true } });

        await expect(run(deployHook, context, "web", "--print")).resolves.toEqual({ data: undefined, text: "" });
        expect(context.printed).toEqual([HOOK_URL]);
        // An error in JSON would land in the secret store; --json and --print refuse to go together.
        await expect(run(deployHook, context, "web", "--print", "--json")).rejects.toThrow("run it without --json");
    });

    it("fails with --print when a URL exists, since Fastploy shows it only when it makes it", async () => {
        const { context } = setup({ "POST /api/v1/apps/app-web/deploy-hook": { created: false } });

        await expect(run(deployHook, context, "web", "--print")).rejects.toThrow(
            "web already has a Deploy hook URL, and Fastploy shows a URL only when it makes it. To replace it, which stops the current one: fastploy deploy-hook web --rotate --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB",
        );
        expect(context.printed).toEqual([]);
    });

    it("replaces the URL only once a person confirms", async () => {
        const { server, context } = setup({
            "POST /api/v1/apps/app-web/deploy-hook?rotate=true": { url: HOOK_URL, created: true },
        });

        await expect(run(deployHook, context, "web", "--rotate")).rejects.toMatchObject({
            code: "confirmation_required",
            exitCode: 2,
            details: { service: "web" },
        });
        expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

        const result = await run(deployHook, context, "web", "--rotate", "--yes");
        expect(result.text).toMatch(/^web has a new Deploy hook URL; the old one no longer deploys\./);
        expect(JSON.stringify(result)).not.toContain("hook-1");
        expect(server.calls.at(-1)?.path).toBe("/api/v1/apps/app-web/deploy-hook?rotate=true");
    });
});

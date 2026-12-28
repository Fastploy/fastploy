import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createTestApp } from "@/__tests__/app-test.utils";
import {
    appDeployment,
    asJson,
    DASHBOARD_PROJECT,
    environment,
    fakeApi,
    LINK,
    run,
    stackSummary,
    tempFolder,
    tempRepository,
    testContext,
    WITHOUT_REPOSITORY,
} from "../cli-test.fixture";
import { deploy, plan, promote, status } from "./deploy";

const sha = "a".repeat(40);
const readyPlan = (patch: object = {}) => ({
    id: "plan",
    stackId: "stack",
    environmentId: "environment",
    commitSha: sha,
    status: "READY",
    issues: [],
    services: [
        { service: "web", action: "update", changes: ["replicas: 1 → 2"] },
        { service: "db", action: "unchanged", changes: [] },
    ],
    missingSecrets: [],
    secretSource: "fastploy",
    createdAt: new Date().toISOString(),
    ...patch,
});
const deployment = (status: string, services: object[]) => ({
    id: "run",
    stackId: "stack",
    status,
    trigger: "CLI",
    replacedBy: null,
    commitSha: sha,
    errorMessage:
        status === "ERROR" ? "web: The image ghcr.io/acme/web:1 does not exist. Check its name and tag." : null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
    services,
});
const web = (status: string, patch: object = {}) => ({
    name: "web",
    appId: "app-web",
    deploymentId: "d-web",
    status,
    errorMessage: null,
    failedStage: null,
    image: null,
    urls: ["https://shop.example.com"],
    addresses: [address("ACTIVE")],
    ...patch,
});
function address(status: string, patch: object = {}) {
    return { url: "https://shop.example.com", status, message: null, pending: false, ...patch };
}

function setup(routes: Record<string, unknown>, options: Parameters<typeof testContext>[0] = {}) {
    const repository = tempRepository(LINK);
    const server = fakeApi({
        "GET /api/v1/environments/environment/stack": stackSummary(),
        "GET /api/v1/apps?projectId=project": [],
        ...routes,
    });
    return { ...repository, server, context: testContext({ cwd: repository.root, fetch: server.fetch, ...options }) };
}

describe("plan", () => {
    it("plans the branch on GitHub, or this checkout's file with --local", async () => {
        const { context, server, root } = setup({ "POST /api/v1/stacks/stack/plan": readyPlan() });
        const remote = await run(plan, context);
        expect(remote.text).toBe(
            [
                "Plan for Production from main at aaaaaaa:",
                "~ changes   web",
                "      replicas: 1 → 2",
                "  unchanged db",
            ].join("\n"),
        );
        expect(remote.exitCode).toBe(0);
        await writeFile(path.join(root, "fastploy.yaml"), "version: 1\nservices:\n  web: { port: 80 }\n");
        await run(plan, context, "--local");
        expect(server.calls.at(-1)?.body).toEqual({ file: "version: 1\nservices:\n  web: { port: 80 }\n" });
    });

    it("plans an image CI built, and shows the image a service runs next to the file's", async () => {
        const image = { file: "ghcr.io/acme/web", deploys: "ghcr.io/acme/web:abc123" };
        const { context, server } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({
                services: [
                    {
                        service: "web",
                        action: "unchanged",
                        changes: [],
                        image,
                        pull: "pulled with Registry connection GHCR acme (best match)",
                    },
                    {
                        service: "proxy",
                        action: "unchanged",
                        changes: [],
                        pull: "public image, needs no Registry connection",
                    },
                ],
            }),
        });
        const result = await run(plan, context, "--image", "web=abc123");
        expect(result.text).toBe(
            [
                "Plan for Production from main at aaaaaaa:",
                "  unchanged web",
                "      runs ghcr.io/acme/web:abc123; fastploy.yaml has ghcr.io/acme/web",
                "      pulled with Registry connection GHCR acme (best match)",
                "  unchanged proxy",
                "      public image, needs no Registry connection",
            ].join("\n"),
        );
        expect(server.calls.at(-1)?.body).toEqual({ images: { web: "abc123" } });
    });

    it("exits 1 for an invalid file or a blocked change, and lists missing secrets with the fix", async () => {
        const invalid = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({
                status: "INVALID",
                commitSha: null,
                issues: [{ message: "Expected number", path: "services.web.port", line: 4 }],
                services: [],
            }),
        });
        const result = await run(plan, invalid.context);
        expect(result.exitCode).toBe(1);
        expect(result.text).toContain("fastploy.yaml is invalid:\n  line 4, services.web.port: Expected number");

        const blocked = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({
                services: [
                    { service: "db", action: "blocked", changes: [], reason: "Volumes cannot shrink." },
                    { service: "old", action: "orphaned", changes: [], hasData: true },
                    {
                        service: "new",
                        action: "create",
                        changes: [],
                        warning: "Fastploy couldn't reach 10.0.0.5:5000 to check 10.0.0.5:5000/new:1.",
                    },
                ],
                missingSecrets: [{ service: "new", names: ["STRIPE_KEY"] }],
            }),
        });
        const refused = await run(plan, blocked.context);
        expect(refused.exitCode).toBe(1);
        expect(refused.text).toContain("! blocked   db\n      Volumes cannot shrink.");
        expect(refused.text).toContain(
            "+ new       new\n      warning: Fastploy couldn't reach 10.0.0.5:5000 to check 10.0.0.5:5000/new:1.",
        );
        expect(refused.text).toContain(
            "- not in the file old\n      Released when applied; its data stays unless deleted.",
        );
        expect(refused.text).toContain(
            "new: STRIPE_KEY. Run fastploy env request STRIPE_KEY --service new and send the link to a person, or set each at a terminal with fastploy env set NAME --service new.",
        );
    });

    it("says how to link an unlinked repository, and plans another Environment by name", async () => {
        const { root } = tempRepository();
        await expect(run(plan, testContext({ cwd: root }))).rejects.toMatchObject({ code: "not_linked" });
        const { context } = setup({
            "GET /api/v1/environments?projectId=project": [
                environment({ id: "staging", name: "Staging", slug: "staging" }),
            ],
            "GET /api/v1/environments/staging/stack": stackSummary({ id: "stage-stack" }),
            "POST /api/v1/stacks/stage-stack/plan": readyPlan(),
        });
        expect((await run(plan, context, "--environment", "staging")).exitCode).toBe(0);
        await expect(run(plan, context, "--environment", "qa")).rejects.toThrow("No Environment named qa.");
        const unlinked = setup({
            "GET /api/v1/environments?projectId=project": [
                environment({ id: "staging", name: "Staging", slug: "staging" }),
            ],
        });
        await expect(run(plan, unlinked.context, "--environment", "staging")).rejects.toThrow(
            "Staging does not follow a fastploy.yaml, or your group does not cover the whole Project. Run fastploy link --environment staging in the GitHub repository that has the file, or ask an admin for the Project. Commands that name a service work without the file, such as fastploy deploy SERVICE.",
        );
    });
});

describe("deploy", () => {
    it("asks an agent to confirm changes, applies with --yes, and follows the deployment", async () => {
        let polls = 0;
        const { context, server } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": { stackDeploymentId: "run", waitingForSecrets: false, changed: ["web"] },
            "GET /api/v1/stack-deployments/run": () =>
                polls++ === 0 ? deployment("DEPLOYING", [web("BUILDING")]) : deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        await expect(run(deploy, context)).rejects.toMatchObject({
            code: "confirmation_required",
            exitCode: 2,
            message: "Apply these changes to Production? Run again with --yes to confirm.",
        });
        const result = await run(deploy, { ...context, yes: true });
        expect(result.exitCode).toBe(0);
        expect(result.text).toBe(
            "Deployed aaaaaaa to Production.\n  web                  Deployed   https://shop.example.com",
        );
        expect(context.logs).toEqual(expect.arrayContaining(["web: Building", "web: Deployed"]));
        // Each run sends its own key, so its retries never start a second deployment.
        expect(server.calls.find(({ path: call }) => call.endsWith("/apply"))?.body).toEqual({
            deleteOrphans: [],
            idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
        });
    });

    it("shows the plan it asks to confirm, on standard error without --json and in error.plan with it", async () => {
        const { context } = setup({ "POST /api/v1/stacks/stack/plan": readyPlan() });
        await expect(run(deploy, context)).rejects.toMatchObject({ exitCode: 2 });
        expect(context.logs.at(-1)).toBe("~ changes   web\n      replicas: 1 → 2\n  unchanged db");

        const agent = setup({ "POST /api/v1/stacks/stack/plan": readyPlan() });
        await expect(run(deploy, agent.context, "--json")).rejects.toMatchObject({
            exitCode: 2,
            details: { plan: { id: "plan", services: [{ service: "web", action: "update" }, { service: "db" }] } },
        });
        expect(agent.context.logs.some((line) => line.includes("changes   web"))).toBe(false);
    });

    it("waits until Fastploy finished an address, and does not wait for an owner's DNS", async () => {
        let polls = 0;
        const docs = address("PENDING_DNS", {
            url: "https://docs.example.com",
            message: "Add a CNAME record for docs.example.com.",
        });
        const { context } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": { stackDeploymentId: "run", waitingForSecrets: false, changed: ["web"] },
            "GET /api/v1/stack-deployments/run": () =>
                deployment("DEPLOYED", [
                    web("DEPLOYED", {
                        addresses: [
                            polls++ < 2 ? address("ISSUING_CERTIFICATE", { pending: true }) : address("ACTIVE"),
                            docs,
                        ],
                    }),
                ]),
        });
        const result = await run(deploy, context, "--yes");
        expect(polls).toBe(3);
        expect(result.exitCode).toBe(0);
        expect(result.text).toBe(
            [
                "Deployed aaaaaaa to Production.",
                "  web                  Deployed   https://shop.example.com",
                "      https://docs.example.com is not live yet: Add a CNAME record for docs.example.com.",
            ].join("\n"),
        );
    });

    it("warns when GitHub has another commit than this checkout, and says whether to push or pull", async () => {
        const { context, head } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({ services: [] }),
            "POST /api/v1/plans/plan/apply": { waitingForSecrets: false, changed: [] },
        });
        const result = await run(deploy, context);
        expect(result.text).toBe("Nothing to deploy: every service is up to date.");
        expect(context.logs[0]).toBe(
            `Deploying aaaaaaa, the head of main on GitHub. This checkout at ${head.slice(0, 7)} does not have it; pull to see what deploys.`,
        );

        const ahead = setup({});
        ahead.git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "local",
        );
        const pushed = readyPlan({ services: [], commitSha: ahead.head });
        const server = fakeApi({
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "POST /api/v1/stacks/stack/plan": pushed,
            "POST /api/v1/plans/plan/apply": { waitingForSecrets: false, changed: [] },
        });
        await run(deploy, { ...ahead.context, fetch: server.fetch });
        expect(ahead.context.logs[0]).toBe(
            `Deploying ${ahead.head.slice(0, 7)}, the head of main on GitHub. This checkout is at ${ahead.git("rev-parse", "--short=7", "HEAD")}; push first to deploy it.`,
        );
    });

    it("says which services keep running an earlier commit because nothing they build from changed", async () => {
        const worker = (folders: string[]) => ({
            service: "worker",
            action: "unchanged",
            changes: [],
            runs: { commit: "b".repeat(40), folders },
        });
        const { context } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({
                services: [{ service: "web", action: "update", changes: ["replicas: 1 → 2"] }, worker(["apps/worker"])],
            }),
            "POST /api/v1/plans/plan/apply": { stackDeploymentId: "run", waitingForSecrets: false, changed: ["web"] },
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        expect((await run(plan, context)).text).toContain(
            "  unchanged worker\n      runs bbbbbbb, no changes in apps/worker",
        );
        expect((await run(deploy, context, "--yes")).text).toBe(
            [
                "Deployed aaaaaaa to Production.",
                "  web                  Deployed   https://shop.example.com",
                "  worker               runs bbbbbbb, no changes in apps/worker",
            ].join("\n"),
        );

        const unchanged = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({ services: [worker(["docker", "."])] }),
            "POST /api/v1/plans/plan/apply": { waitingForSecrets: false, changed: [] },
        });
        expect((await run(deploy, unchanged.context)).text).toBe(
            "Nothing to deploy: every service is up to date.\n  worker               runs bbbbbbb, no changes in docker or the repository",
        );
    });

    it("says when changes applied to running services without a deployment", async () => {
        const { context } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({
                services: [{ service: "db", action: "update", changes: ["extension vector added"], live: true }],
            }),
            "POST /api/v1/plans/plan/apply": { waitingForSecrets: false, changed: ["db"] },
        });
        const result = await run(deploy, context, "--yes");
        expect(result.text).toBe("Applied to db while running; nothing needed a new deployment.");
    });

    it("stops for missing secrets with the command that requests them", async () => {
        const { context } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({ missingSecrets: [{ service: "web", names: ["A", "B"] }] }),
            "POST /api/v1/plans/plan/apply": { waitingForSecrets: true, changed: ["web"] },
        });
        await expect(run(deploy, context, "--yes")).rejects.toMatchObject({
            code: "missing_secrets",
            message:
                "The services exist now but wait for secrets:\nweb: A, B. Run fastploy env request A B --service web and send the link to a person, or set each at a terminal with fastploy env set NAME --service web.\nThen run fastploy deploy again.",
            details: { secretSource: "fastploy" },
        });
    });

    it("names the Environment in every command it suggests for another Environment", async () => {
        const { context } = setup({
            "GET /api/v1/environments?projectId=project": [
                environment({ id: "env-staging", name: "Staging", slug: "staging" }),
            ],
            "GET /api/v1/environments/env-staging/stack": stackSummary({
                id: "stage-stack",
                environment: { name: "Staging", slug: "staging", type: "STAGING" },
            }),
            "POST /api/v1/stacks/stage-stack/plan": readyPlan({ missingSecrets: [{ service: "web", names: ["A"] }] }),
            "POST /api/v1/plans/plan/apply": { waitingForSecrets: true, changed: ["web"] },
        });
        const planned = await run(plan, context, "--environment", "Staging");
        expect(planned.text).toContain(
            "web: A. Run fastploy env request A --service web --environment staging and send the link to a person, or set each at a terminal with fastploy env set NAME --service web --environment staging.",
        );
        await expect(run(deploy, context, "--environment", "Staging", "--yes")).rejects.toMatchObject({
            code: "missing_secrets",
            message:
                "The services exist now but wait for secrets:\nweb: A. Run fastploy env request A --service web --environment staging and send the link to a person, or set each at a terminal with fastploy env set NAME --service web --environment staging.\nThen run fastploy deploy --environment staging again.",
        });
    });

    it("deletes only services named for deletion, and reports failures with their logs command", async () => {
        const orphaned = readyPlan({
            services: [{ service: "old", action: "orphaned", changes: [], hasData: true }],
            secretSource: "vault",
            missingSecrets: [],
        });
        const { context, server } = setup({
            "POST /api/v1/stacks/stack/plan": orphaned,
            "POST /api/v1/plans/plan/apply": { stackDeploymentId: "run", waitingForSecrets: false, changed: [] },
            "GET /api/v1/stack-deployments/run": deployment("ERROR", [
                web("ERROR", {
                    errorMessage:
                        "The build failed: exit code 1. Its log shows the error. Run fastploy logs web --deployment for its log.",
                    failedStage: "BUILD",
                }),
            ]),
            "GET /api/v1/apps/app-web/deploy/d-web/logs?tailLines=20": {
                appId: "app-web",
                deploymentId: "d-web",
                tailLines: 20,
                logs: "Cloning\nerror: no Dockerfile\n",
            },
        });
        await expect(run(deploy, context, "--yes", "--confirm-delete", "web")).rejects.toThrow(
            "Only services no longer in the file can be deleted; web is not one.",
        );
        const person = { ...context, interactive: true, prompt: async () => "yes" };
        const failed = await run(deploy, person, "--confirm-delete", "old");
        expect(server.calls.find(({ path: call }) => call.endsWith("/apply"))?.body).toEqual({
            deleteOrphans: ["old"],
            idempotencyKey: expect.any(String),
        });
        // A build that failed exits 4, so CI can tell it from a rollout that never became ready.
        expect(failed.exitCode).toBe(4);
        expect(failed.text).toBe(
            [
                "The deployment to Production failed.",
                "  web                  Failed     The build failed: exit code 1. Its log shows the error. Run fastploy logs web --deployment for its log.",
                "      Cloning",
                "      error: no Dockerfile",
            ].join("\n"),
        );
        expect(failed.data).toMatchObject({ services: [{ name: "web", log: ["Cloning", "error: no Dockerfile"] }] });
        const cancelled = { ...context, interactive: true, prompt: async () => "n" };
        await expect(run(deploy, cancelled)).rejects.toThrow("Cancelled. Nothing changed.");
    });

    it("deploys an image CI built without asking, builds nothing else, and names the image each service runs", async () => {
        const image = { file: "ghcr.io/acme/web", deploys: "ghcr.io/acme/web:abc123" };
        const retagged = readyPlan({
            services: [
                {
                    service: "web",
                    action: "update",
                    changes: ["image: ghcr.io/acme/web:old → ghcr.io/acme/web:abc123"],
                    tagOnly: true,
                    image,
                },
                { service: "worker", action: "unchanged", changes: [] },
            ],
        });
        const { context, server } = setup({
            "POST /api/v1/stacks/stack/plan": retagged,
            "POST /api/v1/plans/plan/apply": { stackDeploymentId: "run", waitingForSecrets: false, changed: ["web"] },
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [
                web("DEPLOYED", { image: "ghcr.io/acme/web:abc123" }),
            ]),
        });

        const result = await run(deploy, context, "--image", "web=ghcr.io/acme/web:abc123");

        expect(result.exitCode).toBe(0);
        expect(server.calls.find(({ path: call }) => call.endsWith("/plan"))?.body).toEqual({
            images: { web: "ghcr.io/acme/web:abc123" },
        });
        expect(result.data).toMatchObject({ services: [{ name: "web", image: "ghcr.io/acme/web:abc123" }] });

        // Anything beyond a tag still needs a person.
        const mixed = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({
                services: [...retagged.services, { service: "db", action: "update", changes: ["replicas: 1 → 2"] }],
            }),
        });
        await expect(run(deploy, mixed.context, "--image", "web=abc123")).rejects.toMatchObject({ exitCode: 2 });
    });

    it("refuses --image that is not SERVICE=REFERENCE, and passes on Fastploy's refusal of another repository", async () => {
        const refused = Response.json(
            {
                detail: "ghcr.io/evil/web:1 is another repository than ghcr.io/acme/web. Only its tag or digest can change here.",
            },
            { status: 400 },
        );
        const { context, server } = setup({ "POST /api/v1/stacks/stack/plan": refused });
        for (const [value, message] of [
            ["web", "--image takes SERVICE=TAG, such as web=aaaaaaa; web is not one."],
            ["=abc", "--image takes SERVICE=TAG"],
            ["web=", "--image takes SERVICE=TAG"],
        ])
            await expect(run(deploy, context, "--image", value)).rejects.toThrow(message);
        await expect(run(deploy, context, "--image", "web=a", "--image", "web=b")).rejects.toThrow(
            "--image names web twice.",
        );
        expect(server.calls.some(({ path: call }) => call.endsWith("/plan"))).toBe(false);

        await expect(run(deploy, context, "--image", "web=ghcr.io/evil/web:1")).rejects.toMatchObject({
            exitCode: 1,
            message: expect.stringContaining("is another repository than ghcr.io/acme/web"),
        });
    });

    it("waits for a deployment that started first, such as one a push started", async () => {
        const running = deployment("DEPLOYING", [web("BUILDING")]);
        let polls = 0;
        const { context, server } = setup({
            "GET /api/v1/environments/environment/stack": stackSummary({
                latestDeployment: { ...running, id: "push" },
            }),
            "GET /api/v1/stack-deployments/push": () =>
                polls++ === 0 ? running : deployment("DEPLOYED", [web("DEPLOYED")]),
            "POST /api/v1/stacks/stack/plan": readyPlan({ services: [] }),
            "POST /api/v1/plans/plan/apply": { waitingForSecrets: false, changed: [] },
        });
        const result = await run(deploy, context, "--image", "web=abc123");
        expect(result.text).toBe("Nothing to deploy: every service is up to date.");
        expect(context.logs).toContain("Waiting for the deployment of aaaaaaa that started first.");
        const order = server.calls.map(({ method, path: call }) => `${method} ${call}`);
        expect(order.lastIndexOf("GET /api/v1/stack-deployments/push")).toBeLessThan(
            order.indexOf("POST /api/v1/stacks/stack/plan"),
        );
    });

    it("returns once started with --no-wait, refuses invalid or blocked plans, and gives up after --timeout", async () => {
        const { context } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": { stackDeploymentId: "run", waitingForSecrets: false, changed: ["web"] },
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYING", [web("DEPLOYING")]),
        });
        const started = await run(deploy, context, "--yes", "--no-wait");
        expect(started.text).toBe(
            "Deploying aaaaaaa to Production. Follow it with fastploy status --commit aaaaaaa --wait.",
        );
        await expect(run(deploy, context, "--yes", "--timeout", "1")).rejects.toMatchObject({ code: "timeout" });
        await expect(run(deploy, context, "--yes", "--timeout", "soon")).rejects.toThrow("--timeout takes a number");

        const invalid = setup({ "POST /api/v1/stacks/stack/plan": readyPlan({ status: "INVALID", services: [] }) });
        await expect(run(deploy, invalid.context)).rejects.toMatchObject({ code: "invalid_file" });
        const blocked = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({
                services: [{ service: "db", action: "blocked", changes: [], reason: "Volumes cannot shrink." }],
            }),
        });
        await expect(run(deploy, blocked.context)).rejects.toMatchObject({
            code: "blocked",
            message: "Fastploy refuses these changes: db: Volumes cannot shrink.",
        });
    });
});

describe("status", () => {
    it("summarizes the Stack and its latest deployment", async () => {
        const { context } = setup({
            "GET /api/v1/environments/environment/stack": stackSummary({
                autoDeploy: true,
                latestDeployment: deployment("DEPLOYED", [web("DEPLOYED")]),
            }),
        });
        const result = await run(status, context);
        expect(result.text).toMatch(
            /^Production follows acme\/shop@main:fastploy\.yaml, deploying on push\.\nLatest deployment: Deployed at aaaaaaa, /,
        );
        expect(result.text).toContain("  web                  https://shop.example.com");
        expect(result.text).not.toContain("Not in fastploy.yaml");
        const fresh = setup({});
        expect((await run(status, fresh.context)).text).toContain(
            "Not deployed yet. fastploy plan shows what deploying would create, and any missing secrets.",
        );
    });

    it("lists the Apps the Environment runs that the file does not name", async () => {
        const { context } = setup({
            "GET /api/v1/apps?projectId=project": [
                createTestApp({ id: "app-web", name: "web", projectId: "project", environmentId: "environment" }),
                createTestApp({
                    id: "app-cache",
                    name: "cache",
                    appType: "REDIS",
                    projectId: "project",
                    environmentId: "environment",
                }),
                createTestApp({ id: "app-other", name: "other", projectId: "project", environmentId: "staging" }),
            ],
        });
        const result = await run(status, context);
        expect(result.text).toMatch(/\n {2}web {18}https:\/\/shop\.example\.com\nNot in fastploy\.yaml:\n {2}cache$/);
        expect(result.data).toMatchObject({ outsideTheFile: [{ name: "cache", appId: "app-cache" }] });
    });

    it("exits 0 only when the commit runs everywhere", async () => {
        const deployments = `GET /api/v1/stacks/stack/deployments?commit=${sha}`;
        const done = setup({ [deployments]: [deployment("DEPLOYED", [web("DEPLOYED")])] });
        expect((await run(status, done.context, "--commit", sha)).exitCode).toBe(0);
        const running = setup({ [deployments]: [deployment("DEPLOYING", [web("DEPLOYING")])] });
        expect(await run(status, running.context, "--commit", sha)).toMatchObject({
            exitCode: 1,
            text: "aaaaaaa is deploying: Deploying.",
        });
        // Without a failed service that says why, the deployment's own reason heads the result.
        const failed = setup({
            [deployments]: [deployment("ERROR", [web("DEPLOYED")])],
            "GET /api/v1/apps/app-web/deploy/d-web/logs?tailLines=20": {
                appId: "app-web",
                deploymentId: "d-web",
                tailLines: 20,
                logs: "",
            },
        });
        expect(await run(status, failed.context, "--commit", sha)).toMatchObject({
            exitCode: 1,
            text: expect.stringMatching(
                /^The deployment to Production failed: web: The image ghcr\.io\/acme\/web:1 does not exist\./,
            ),
        });
        const none = setup({ [deployments]: [] });
        expect(await run(status, none.context, "--commit", sha)).toMatchObject({
            exitCode: 1,
            text: "aaaaaaa has not been deployed. Production applies plans on request: fastploy deploy deploys the head of main.",
        });
        const automatic = setup({
            "GET /api/v1/environments/environment/stack": stackSummary({ autoDeploy: true }),
            [deployments]: [],
        });
        expect((await run(status, automatic.context, "--commit", sha)).text).toBe(
            "aaaaaaa has not been deployed. Production deploys a push once its plan is safe; fastploy plan shows whether it waits for secrets or a blocked change.",
        );
        await expect(run(status, none.context, "--commit", "main")).rejects.toThrow(
            "--commit takes a commit SHA or HEAD.",
        );
    });

    it("says which later commit replaced a deployed commit, and still exits 0 for it", async () => {
        const deployments = `GET /api/v1/stacks/stack/deployments?commit=${sha}`;
        const replacedBy = { id: "later", commitSha: "b".repeat(40), finishedAt: "2026-09-29T10:00:00.000Z" };
        const replaced = setup({
            [deployments]: [{ ...deployment("DEPLOYED", [web("DEPLOYED")]), replacedBy }],
        });

        const result = await run(status, replaced.context, "--commit", sha);

        expect(result.exitCode).toBe(0);
        expect(asJson(result.data)).toMatchObject({ status: "DEPLOYED", replacedBy });
        expect(result.text.split("\n")[0]).toBe(
            "Deployed aaaaaaa to Production, since replaced by bbbbbbb on 29 Sep 2026, 10:00 UTC, which runs now.",
        );

        const waited = setup({
            [deployments]: [deployment("DEPLOYED", [web("DEPLOYED")])],
            "GET /api/v1/stack-deployments/run": {
                ...deployment("DEPLOYED", [web("DEPLOYED")]),
                replacedBy: { ...replacedBy, finishedAt: null },
            },
        });
        const late = await run(status, waited.context, "--commit", sha, "--wait");
        expect(late.exitCode).toBe(0);
        expect(late.text.split("\n")[0]).toBe(
            "Deployed aaaaaaa to Production, since replaced by bbbbbbb, which runs now.",
        );
    });

    it("sees a commit deployed service by service, such as by a Deploy hook", async () => {
        const deployments = `GET /api/v1/stacks/stack/deployments?commit=${sha}`;
        const history = (status: string, extra: object = {}) => [
            {
                deploymentId: "d-hook",
                appId: "app-web",
                status,
                gitCommit: sha,
                createdAt: "2026-10-07T10:00:00.000Z",
                ...extra,
            },
            {
                deploymentId: "d-old",
                appId: "app-web",
                status: "SHUTDOWN",
                gitCommit: "c".repeat(40),
                createdAt: "2026-10-06T10:00:00.000Z",
            },
        ];
        const ran = setup({
            [`GET /api/v1/stacks/stack/deployments?commit=${sha.slice(0, 7)}`]: [],
            "GET /api/v1/apps/app-web/deploy": history("DEPLOYED"),
        });
        expect(await run(status, ran.context, "--commit", sha.slice(0, 7))).toEqual({
            data: {
                commit: sha.slice(0, 7),
                deployment: null,
                services: [{ service: "web", deploymentId: "d-hook", status: "DEPLOYED" }],
            },
            text: "aaaaaaa runs in web, deployed service by service (a Deploy hook, the dashboard or the REST API), not by a deployment of the Environment.",
            exitCode: 0,
        });

        const building = setup({ [deployments]: [], "GET /api/v1/apps/app-web/deploy": history("BUILDING") });
        expect(await run(status, building.context, "--commit", sha)).toMatchObject({
            exitCode: 1,
            text: expect.stringMatching(/^aaaaaaa is deploying in web, deployed service by service/),
        });

        const failed = setup({
            [deployments]: [],
            "GET /api/v1/apps/app-web/deploy": history("ERROR", {
                errorMessage: "The build failed.",
                failedStage: "BUILD",
            }),
        });
        expect(await run(status, failed.context, "--commit", sha)).toMatchObject({
            exitCode: 4,
            text: "aaaaaaa failed in web: The build failed. fastploy logs web --deployment-id d-hook shows its log.",
        });

        const cancelled = setup({ [deployments]: [], "GET /api/v1/apps/app-web/deploy": history("CANCELLED") });
        for (const wait of [[], ["--wait"]])
            expect(await run(status, cancelled.context, "--commit", sha, ...wait)).toMatchObject({
                exitCode: 1,
                text: "The deployment of aaaaaaa was cancelled in web.",
            });

        let polls = 0;
        const waited = setup({
            [deployments]: [],
            "GET /api/v1/apps/app-web/deploy": () => history(polls++ < 1 ? "DEPLOYING" : "DEPLOYED"),
        });
        const result = await run(status, waited.context, "--commit", sha, "--wait");
        expect(result.exitCode).toBe(0);
        expect(waited.context.logs.some((line) => line.includes("someone must deploy"))).toBe(false);
    });

    it("waits for a commit to be deployed, resolving HEAD", async () => {
        let calls = 0;
        const { context, head } = setup({});
        const server = fakeApi({
            "GET /api/v1/environments/environment/stack": stackSummary(),
            [`GET /api/v1/stacks/stack/deployments?commit=${head}`]: () =>
                calls++ < 2 ? [] : [deployment("DEPLOYED", [web("DEPLOYED")])],
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        const result = await run(status, { ...context, fetch: server.fetch }, "--commit", "HEAD", "--wait");
        expect(result.exitCode).toBe(0);
        expect(context.logs[0]).toBe(`Production applies plans on request: someone must deploy ${head.slice(0, 7)}.`);
        const deployed = setup({
            [`GET /api/v1/stacks/stack/deployments?commit=${sha}`]: [deployment("DEPLOYED", [web("DEPLOYED")])],
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        await run(status, deployed.context, "--commit", sha, "--wait");
        expect(deployed.context.logs.some((line) => line.includes("someone must deploy"))).toBe(false);
        const never = fakeApi({
            "GET /api/v1/environments/environment/stack": stackSummary({ autoDeploy: true }),
            [`GET /api/v1/stacks/stack/deployments?commit=${sha}`]: [],
        });
        await expect(
            run(status, { ...context, fetch: never.fetch }, "--commit", sha, "--wait", "--timeout", "1"),
        ).rejects.toThrow("aaaaaaa was not deployed within 1 minutes.");
    });

    describe("of a push that never deploys", () => {
        const linked = stackSummary({ autoDeploy: true });
        const waiting = (plan: unknown, stack: object | (() => object) = linked) => {
            const { context, server } = setup({
                "GET /api/v1/environments/environment/stack": linked,
                [`GET /api/v1/stacks/stack/deployments?commit=${sha}`]: [],
                "GET /api/v1/stacks/stack": stack,
                "POST /api/v1/stacks/stack/plan": plan,
            });
            const started = context.now();
            const wait = run(status, context, "--commit", sha, "--wait", "--timeout", "10");
            return { wait, server, minutes: () => (context.now() - started) / 60_000 };
        };

        it("ends the wait with the secrets it misses or the change Fastploy refuses", async () => {
            const missing = waiting(readyPlan({ missingSecrets: [{ service: "web", names: ["STRIPE_KEY"] }] }));
            await expect(missing.wait).rejects.toMatchObject({
                code: "missing_secrets",
                exitCode: 1,
                message: expect.stringMatching(/^aaaaaaa waits for secrets:\nweb: STRIPE_KEY\./),
            });
            expect(missing.minutes()).toBeLessThan(2);

            const services = [{ service: "db", action: "blocked", changes: [], reason: "Volumes never shrink." }];
            await expect(waiting(readyPlan({ services })).wait).rejects.toMatchObject({ code: "blocked", exitCode: 1 });
        });

        it("names the newer push that took its place", async () => {
            await expect(waiting(readyPlan({ commitSha: "b".repeat(40) })).wait).rejects.toMatchObject({
                code: "not_deployed",
                exitCode: 1,
                message:
                    "aaaaaaa was not deployed: main is at bbbbbbb on GitHub, and Fastploy deploys its newest push. Follow that one with fastploy status --commit bbbbbbb --wait.",
            });
        });

        it("keeps waiting while it is queued, its plan is safe, or this key may not plan", async () => {
            const newer = readyPlan({ commitSha: "b".repeat(40) });
            const queued = waiting(newer, stackSummary({ autoDeploy: true, queuedCommitSha: sha }));
            await expect(queued.wait).rejects.toMatchObject({ code: "timeout" });
            expect(queued.server.calls.some(({ contract }) => contract === "planStack")).toBe(false);

            await expect(waiting(readyPlan()).wait).rejects.toMatchObject({ code: "timeout" });
            const forbidden = () => Response.json({ detail: "This API key can only read." }, { status: 403 });
            await expect(waiting(forbidden).wait).rejects.toMatchObject({ code: "timeout" });
        });
    });

    it("names a push that waits for the running deployment", async () => {
        const { context } = setup({
            "GET /api/v1/environments/environment/stack": stackSummary({
                queuedCommitSha: "c".repeat(40),
                latestDeployment: deployment("DEPLOYING", []),
            }),
        });
        expect((await run(status, context)).text).toContain(
            "Queued: ccccccc, pushed while it deployed; it deploys once that one ends.",
        );
    });
});

describe("deploy SERVICE", () => {
    it.each(WITHOUT_REPOSITORY)("deploys one App without a repository, by $how", async ({ link, flags }) => {
        const server = fakeApi({
            ...DASHBOARD_PROJECT,
            "POST /api/v1/apps/app-web/deploy": { deploymentId: "d-web", status: "PENDING" },
            "GET /api/v1/apps/app-web/deploy/d-web": appDeployment(),
        });
        const context = testContext({ cwd: tempFolder(link), fetch: server.fetch });

        const result = await run(deploy, context, "web", ...flags);

        expect(result).toMatchObject({ text: "Deployed web.", data: { service: "web", status: "DEPLOYED" } });
        const started = await run(deploy, context, "web", "--no-wait", ...flags);
        const again = flags.length ? " --project Shop --environment production" : "";
        expect(started.text).toBe(`Deploying web. Follow it with fastploy logs web --deployment${again}.`);
    });

    it("leaves the other services alone in a linked repository, and refuses what only the file's deployment takes", async () => {
        const { context, server } = setup({
            "POST /api/v1/apps/app-web/deploy": { deploymentId: "d-web", status: "PENDING" },
            "GET /api/v1/apps/app-web/deploy/d-web": appDeployment(),
        });
        await run(deploy, context, "web");
        expect(server.calls.some(({ path: call }) => call.endsWith("/plan"))).toBe(false);
        await expect(run(deploy, context, "web", "--image", "web=a")).rejects.toMatchObject({ code: "usage" });
        await expect(run(deploy, context, "web", "api")).rejects.toThrow("Deploy one service at a time");
    });

    it("says why a started deploy waits while Fastploy tries it again", async () => {
        const { context } = setup({
            "POST /api/v1/apps/app-web/deploy": {
                deploymentId: "d-web",
                status: "BUILDING",
                errorMessage: "The build Server is offline.",
            },
        });
        const started = await run(deploy, context, "web", "--no-wait");
        expect(started.text).toBe(
            "Deploying web. It waits: The build Server is offline. Fastploy tries again. Follow it with fastploy logs web --deployment.",
        );
        expect(started.data).toMatchObject({
            deploymentId: "d-web",
            status: "BUILDING",
            waiting: "The build Server is offline.",
        });
    });
});

describe("status without a fastploy.yaml", () => {
    it("lists the Environment's services", async () => {
        const server = fakeApi(DASHBOARD_PROJECT);
        const result = await run(status, testContext({ cwd: tempFolder(LINK), fetch: server.fetch }));
        expect(result.text).toContain("web");
        expect(result.text).toContain("db");
    });
});

describe("deploying safely from CI", () => {
    const applied = { stackDeploymentId: "run", waitingForSecrets: false, changed: ["web"] };

    it("deploys one tag to every image service with --image-tag, next to the images named with --image", async () => {
        const { context, server } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan({ services: [] }),
            "POST /api/v1/plans/plan/apply": { waitingForSecrets: false, changed: [] },
        });
        await run(deploy, context, "--image-tag", "v2", "--image", "worker=v3");
        expect(server.calls.find(({ path: call }) => call.endsWith("/plan"))?.body).toEqual({
            images: { worker: "v3" },
            imageTag: "v2",
        });
    });

    it("follows the deployment an earlier run with the same --idempotency-key started, instead of another", async () => {
        const { context, server } = setup({
            "GET /api/v1/stacks/stack/deployments?idempotencyKey=ci-run-7": [
                deployment("DEPLOYING", [web("BUILDING")]),
            ],
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        const result = await run(deploy, context, "--idempotency-key", "ci-run-7");
        expect(result.exitCode).toBe(0);
        expect(server.calls.some(({ path: call }) => call.endsWith("/plan") || call.endsWith("/apply"))).toBe(false);

        const fresh = setup({
            "GET /api/v1/stacks/stack/deployments?idempotencyKey=ci-run-8": [],
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": applied,
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        await run(deploy, fresh.context, "--yes", "--idempotency-key", "ci-run-8", "--no-wait");
        expect(fresh.server.calls.find(({ path: call }) => call.endsWith("/apply"))?.body).toEqual({
            deleteOrphans: [],
            idempotencyKey: "ci-run-8",
        });
    });

    it("sends an apply again with the same key when the connection drops, so it never deploys twice", async () => {
        let attempts = 0;
        const keys: unknown[] = [];
        const server = fakeApi({
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": ({ body }: { body: { idempotencyKey: string } }) => {
                keys.push(body.idempotencyKey);
                return attempts++ === 0 ? new Response("Bad Gateway", { status: 502 }) : applied;
            },
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        const { context } = setup({});
        const result = await run(deploy, { ...context, fetch: server.fetch }, "--yes");
        expect(result.exitCode).toBe(0);
        expect(keys).toHaveLength(2);
        expect(keys[0]).toBe(keys[1]);
    });

    it("waits for a deployment that started between its plan and its apply, then plans again", async () => {
        let applies = 0;
        const { context, server } = setup({
            "GET /api/v1/stacks/stack": stackSummary({
                latestDeployment: { ...deployment("DEPLOYING", []), id: "push" },
            }),
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": () =>
                applies++ === 0
                    ? Response.json(
                          { title: "Conflict", detail: "A Stack Deployment is already running." },
                          { status: 409 },
                      )
                    : applied,
            "GET /api/v1/stack-deployments/push": { ...deployment("DEPLOYED", []), id: "push" },
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        const result = await run(deploy, context, "--yes");
        expect(result.exitCode).toBe(0);
        expect(context.logs).toContain("Waiting for the deployment of aaaaaaa that started first.");
        expect(server.calls.filter(({ path: call }) => call.endsWith("/plan"))).toHaveLength(2);
    });

    it.each([
        ["PREDEPLOY", 5],
        ["ROLLOUT", 6],
        ["IMAGE", 4],
        ["CONFIG", 1],
    ])("exits with the code of the stage a failed deployment stopped at: %s", async (failedStage, exitCode) => {
        const { context } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": applied,
            "GET /api/v1/stack-deployments/run": deployment("ERROR", [
                web("ERROR", { errorMessage: "It failed.", failedStage }),
            ]),
            "GET /api/v1/apps/app-web/deploy/d-web/logs?tailLines=20": {
                appId: "app-web",
                deploymentId: "d-web",
                tailLines: 20,
                logs: "",
            },
        });
        const result = await run(deploy, context, "--yes", "--json");
        expect(result.exitCode).toBe(exitCode);
        expect(result.data).toMatchObject({ services: [{ failedStage }] });
    });

    it("exits 7 when the deployment outlasts --timeout", async () => {
        const { context } = setup({
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": applied,
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYING", [web("BUILDING")]),
        });
        await expect(run(deploy, context, "--yes", "--timeout", "1")).rejects.toMatchObject({
            code: "timeout",
            exitCode: 7,
        });
    });
});

describe("promote", () => {
    const staging = stackSummary({
        id: "stage-stack",
        environmentId: "staging",
        environment: { name: "Staging", slug: "staging", type: "STAGING" },
    });
    const environments = [environment(), environment({ id: "staging", name: "Staging", slug: "staging" })];

    it("deploys the commit and images Staging runs to the linked Environment", async () => {
        const { context, server } = setup({
            "GET /api/v1/environments?projectId=project": environments,
            "GET /api/v1/environments/staging/stack": staging,
            "GET /api/v1/stacks/stage-stack/deployments?limit=50": [
                { ...deployment("ERROR", []), id: "broken" },
                { ...deployment("DEPLOYED", []), id: "staged" },
            ],
            "POST /api/v1/stacks/stack/plan": readyPlan(),
            "POST /api/v1/plans/plan/apply": { stackDeploymentId: "run", waitingForSecrets: false, changed: ["web"] },
            "GET /api/v1/stack-deployments/run": deployment("DEPLOYED", [web("DEPLOYED")]),
        });
        const result = await run(promote, context, "--from", "staging", "--yes");
        expect(result.exitCode).toBe(0);
        expect(context.logs[0]).toBe("Promoting aaaaaaa from Staging to Production.");
        expect(server.calls.find(({ path: call }) => call.endsWith("/plan"))?.body).toEqual({
            release: { stackDeploymentId: "staged" },
        });
        expect(server.calls.find(({ path: call }) => call.endsWith("/apply"))?.body).toMatchObject({
            reason: "promote",
        });
    });

    it("names the commit and each service's image digest with --dry-run, and applies nothing", async () => {
        const digest = `ghcr.io/acme/worker@sha256:${"d".repeat(64)}`;
        const { context, server } = setup({
            "GET /api/v1/environments?projectId=project": environments,
            "GET /api/v1/environments/staging/stack": staging,
            "GET /api/v1/stacks/stage-stack/deployments?limit=50": [{ ...deployment("DEPLOYED", []), id: "staged" }],
            "POST /api/v1/stacks/stack/plan": readyPlan({
                services: [
                    { service: "web", action: "update", changes: ["commit"] },
                    {
                        service: "api",
                        action: "unchanged",
                        changes: [],
                        runs: { commit: "b".repeat(40), folders: ["api"] },
                    },
                    {
                        service: "worker",
                        action: "update",
                        changes: [],
                        image: { file: "ghcr.io/acme/worker:latest", deploys: digest },
                    },
                    { service: "old", action: "orphaned", changes: [] },
                ],
            }),
        });

        const result = await run(promote, context, "--from", "staging", "--dry-run");

        expect(result.exitCode).toBe(0);
        expect(result.data).toMatchObject({
            from: "Staging",
            to: "Production",
            commit: sha,
            services: [
                { service: "web", action: "update", image: null, commit: sha },
                { service: "api", action: "unchanged", image: null, commit: "b".repeat(40) },
                { service: "worker", action: "update", image: digest, commit: null },
            ],
        });
        expect(result.text).toBe(
            [
                "fastploy promote would deploy aaaaaaa from Staging to Production:",
                `~ changes   web                  aaaaaaa`,
                `  unchanged api                  bbbbbbb`,
                `~ changes   worker               ${digest}`,
            ].join("\n"),
        );
        expect(server.calls.find(({ path: call }) => call.endsWith("/plan"))?.body).toEqual({
            release: { stackDeploymentId: "staged" },
        });
        expect(server.calls.some(({ path: call }) => call.endsWith("/apply"))).toBe(false);

        // A plan that cannot apply says why, and exits 1 like plan.
        const blocked = setup({
            "GET /api/v1/environments?projectId=project": environments,
            "GET /api/v1/environments/staging/stack": staging,
            "GET /api/v1/stacks/stage-stack/deployments?limit=50": [{ ...deployment("DEPLOYED", []), id: "staged" }],
            "POST /api/v1/stacks/stack/plan": readyPlan({
                services: [{ service: "web", action: "blocked", changes: [], reason: "No." }],
                missingSecrets: [{ service: "web", names: ["TOKEN"] }],
                secretSource: "vault",
            }),
        });
        const refused = await run(promote, blocked.context, "--from", "staging", "--dry-run");
        expect(refused.exitCode).toBe(1);
        expect(refused.text).toContain(
            "Missing secrets: web: TOKEN. Add them to the linked Zeeli Vault environment with zeeli-vault set.",
        );
    });

    it("needs --from, another Environment, and one that finished a deployment", async () => {
        const { context } = setup({
            "GET /api/v1/environments?projectId=project": environments,
            "GET /api/v1/environments/staging/stack": staging,
            "GET /api/v1/environments/environment/stack": stackSummary(),
            "GET /api/v1/stacks/stage-stack/deployments?limit=50": [{ ...deployment("ERROR", []), id: "broken" }],
        });
        await expect(run(promote, context)).rejects.toMatchObject({ code: "usage" });
        await expect(run(promote, context, "--from", "production", "--to", "Production")).rejects.toThrow(
            "--from and --to both name Production.",
        );
        await expect(run(promote, context, "--from", "staging")).rejects.toThrow(
            "Staging has no finished deployment to promote.",
        );
    });
});

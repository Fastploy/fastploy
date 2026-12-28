// GitHub, the image registry and the Stack runner are what these mocks stand in for;
// the Environments, Stacks, plans, Apps and variables are real rows.
const github = vi.hoisted(() => ({
    file: "",
    state: "open" as "open" | "closed",
    head: "c".repeat(40),
    checks: [] as unknown[],
}));
vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({ default: { run: vi.fn(), reconcile: vi.fn() } }));
vi.mock("@/server/connections/github-app.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return {
        // Keeps the real service's other methods, such as finding the installation a webhook names.
        default: Object.assign(Object.create(original.default), {
            assertRepositorySelection: vi.fn(async () => ({})),
            readRepositoryFile: vi.fn(async (_organizationId: string, _selection: unknown, ref: string) => ({
                content: github.file,
                commitSha: ref.length === 40 ? ref : "b".repeat(40),
                path: "fastploy.yaml",
            })),
            createCheckRun: vi.fn(async (_organizationId: string, _selection: unknown, check: unknown) => {
                github.checks.push(check);
            }),
            getPullRequest: vi.fn(async () => ({
                state: github.state,
                head: { sha: github.head, ref: "feature/checkout" },
            })),
        }),
    };
});

import type { Server } from "node:http";
import { startFakeRegistry } from "@/__tests__/fake-registry.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appVariablesService from "@/server/apps/app-variables.service";
import githubWebhookService from "@/server/connections/github-webhook.service";
import { decodeAppDeploymentSnapshot } from "@/server/deployments/app-deployment.service";
import environmentService from "@/server/projects/environment.service";
import environmentPreviewService from "@/server/stacks/file/environment-preview.service";
import fileStackService from "@/server/stacks/file/file-stack.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

const file = `version: 1
services:
  web:
    image: acme/whoami:v1.11.0
    port: 80
    public: false
    env:
      DATABASE_URL: ${ref("db.DATABASE_URL")}
    secrets: [STRIPE_KEY]
  db:
    database: postgres
    volume: 10GB
`;

describe("Environment Previews", () => {
    const ctx = createPrismaTestContext("environment-preview");
    let registry: Server;
    beforeAll(async () => {
        registry = await startFakeRegistry({
            hosts: {
                "registry-1.docker.io": {
                    repositories: { "acme/whoami": { tags: { "v1.11.0": { ports: ["80/tcp"] } } } },
                },
            },
        });
    });
    afterAll(() => registry.close());
    afterEach(() => vi.unstubAllEnvs());
    beforeEach(() => {
        vi.clearAllMocks();
        github.file = file;
        github.state = "open";
        github.head = "c".repeat(40);
        github.checks = [];
    });

    /** Production follows the file, runs it with its real secret, and has Preview variables for previews. */
    async function production() {
        const client = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("preview");
        const { project, environment } = await createTestProjectAndEnvironment("preview", organization.id, compute.id);
        const installation = await client.gitHubAppInstallation.create({
            data: {
                organizationId: organization.id,
                installationId: String(Math.floor(Math.random() * 1e9)),
                accountLogin: "acme",
                accountType: "Organization",
                repositorySelection: "selected",
                permissions: {},
            },
        });
        const stack = await fileStackService.link(organization.id, {
            projectId: project.id,
            environmentId: environment.id,
            githubAppInstallationId: installation.id,
            githubRepositoryId: "42",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
            gitBranch: "main",
        });
        const plan = await fileStackService.planFromGitHub(organization.id, stack.id);
        await fileStackService.apply(organization.id, plan.id);
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        await appVariablesService.setValues(web.id, { STRIPE_KEY: "sk_live_production" });
        await appVariablesService.setValues(web.id, { STRIPE_KEY: "sk_test_preview" }, "preview");
        await environmentPreviewService.setEnabled(organization.id, stack.id, true);
        return { organizationId: organization.id, project, environment, compute, stack, installation, web };
    }

    const pullRequest = (installationId: string, action: string) => ({
        action,
        number: 12,
        installation: { id: Number(installationId) },
        pull_request: {
            title: "Add checkout",
            head: { ref: "feature/checkout", sha: "a".repeat(40), repo: { full_name: "acme/shop" } },
            base: { ref: "main", repo: { full_name: "acme/shop", name: "shop", owner: { login: "acme" } } },
        },
    });

    it("runs the file of a pull request in its own Environment with Preview variables, and deletes it when the pull request closes", async () => {
        const client = ctx.getDataAccess().client;
        const { project, environment, compute, stack, installation, web } = await production();
        const deliver = (deliveryId: string, action: string) =>
            githubWebhookService.handle({
                deliveryId,
                event: "pull_request",
                payload: pullRequest(installation.installationId, action),
            });

        expect(await deliver("opened-1", "opened")).toEqual({ duplicate: false, deployments: 1 });

        const previewEnvironment = await client.environment.findFirstOrThrow({
            where: { projectId: project.id, type: "PREVIEW" },
            include: { stacks: true },
        });
        expect(previewEnvironment).toMatchObject({
            name: "PR #12",
            slug: "pr-12",
            computeId: compute.id,
            protected: false,
            deletionRequestedAt: null,
        });
        const [previewStack] = previewEnvironment.stacks;
        expect(previewStack).toMatchObject({
            previewSourceStackId: stack.id,
            previewPullRequest: 12,
            gitBranch: "feature/checkout",
            configurationMode: "FILE",
        });
        // The plan check of the Environment it previews is still posted.
        expect(github.checks).toHaveLength(1);

        const previewApps = await client.app.findMany({
            where: { environmentId: previewEnvironment.id },
            include: { appVolumes: true },
            orderBy: { name: "asc" },
        });
        expect(previewApps.map(({ name }) => name)).toEqual(["db", "web"]);
        expect(previewApps[0].appVolumes).toHaveLength(1);
        const previewWeb = previewApps[1];
        expect(previewWeb.id).not.toBe(web.id);
        expect(EnvVarUtils.decrypt(previewWeb.encryptedVariables)).toEqual({
            DATABASE_URL: ref("db.DATABASE_URL"),
            STRIPE_KEY: "sk_test_preview",
        });
        const deployment = await client.stackDeployment.findFirstOrThrow({
            where: { stackId: previewStack.id },
            include: { release: true, apps: true },
        });
        expect(deployment).toMatchObject({ trigger: "GITHUB", release: { sourceCommitSha: github.head } });
        expect(deployment.apps).toHaveLength(2);

        // GitHub sends a delivery again with its ID; a new event never makes a second preview.
        expect(await deliver("opened-1", "opened")).toMatchObject({ duplicate: true });
        await client.stackDeployment.updateMany({ where: { stackId: previewStack.id }, data: { status: "DEPLOYED" } });
        await client.stack.update({ where: { id: previewStack.id }, data: { lifecycleStatus: "RUNNING" } });
        github.head = "d".repeat(40);
        await deliver("synchronize-1", "synchronize");
        expect(await client.environment.count({ where: { projectId: project.id, type: "PREVIEW" } })).toBe(1);
        expect(
            await client.stackDraft.count({ where: { stackId: previewStack.id, sourceCommitSha: github.head } }),
        ).toBeGreaterThan(0);

        github.state = "closed";
        expect(await deliver("closed-1", "closed")).toEqual({ duplicate: false, deployments: 0 });
        expect(
            (await client.environment.findUniqueOrThrow({ where: { id: previewEnvironment.id } })).deletionRequestedAt,
        ).toBeInstanceOf(Date);
        const marked = await client.app.findMany({ where: { projectId: project.id }, orderBy: { name: "asc" } });
        expect(
            marked.map(({ environmentId, deletionStatus }) => [environmentId === environment.id, deletionStatus]),
        ).toEqual([
            [true, null],
            [false, "PENDING"],
            [true, null],
            [false, "PENDING"],
        ]);

        // The App deletion reconciler removes the Apps, each with its database and Volumes, then the Environment.
        await client.app.deleteMany({ where: { environmentId: previewEnvironment.id } });
        await environmentService.continueDeletions();
        expect(await client.environment.findUnique({ where: { id: previewEnvironment.id } })).toBeNull();
        expect(await client.stack.findUnique({ where: { id: previewStack.id } })).toBeNull();
        expect(await client.stack.findUniqueOrThrow({ where: { id: stack.id } })).toMatchObject({
            previewsEnabled: true,
        });
        expect(await client.app.count({ where: { environmentId: environment.id, deletionStatus: null } })).toBe(2);
    });

    it("deploys a preview's services with their Preview variables from the first deployment, without secrets to wait for", async () => {
        github.file =
            "version: 1\nservices:\n  web:\n    image: acme/whoami:v1.11.0\n    port: 80\n    public: false\n";
        const client = ctx.getDataAccess().client;
        const { project, installation, web } = await production();
        await appVariablesService.setValues(web.id, { NODE_ENV: "test" }, "preview");

        expect(
            await githubWebhookService.handle({
                deliveryId: "opened-3",
                event: "pull_request",
                payload: pullRequest(installation.installationId, "opened"),
            }),
        ).toEqual({ duplicate: false, deployments: 1 });

        const previewWeb = await client.app.findFirstOrThrow({
            where: { projectId: project.id, name: "web", environment: { type: "PREVIEW" } },
        });
        // One Deployment, reserved with the Preview variables: the plan missed no secret, so it applied once.
        const [reserved, ...others] = await client.appDeployment.findMany({ where: { appId: previewWeb.id } });
        expect(others).toEqual([]);
        expect(decodeAppDeploymentSnapshot(reserved.encryptedApp).variables).toMatchObject({ NODE_ENV: "test" });
    });

    it("puts a preview behind Team login, and one that is open already at its next push", async () => {
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        github.file =
            "version: 1\nservices:\n  web:\n    image: acme/whoami:v1.11.0\n    port: 80\n    protection: none\n";
        const client = ctx.getDataAccess().client;
        const { environment, installation, project, web } = await production();
        const deliver = (deliveryId: string, action: string) =>
            githubWebhookService.handle({
                deliveryId,
                event: "pull_request",
                payload: pullRequest(installation.installationId, action),
            });
        await deliver("opened-team", "opened");
        const previewWeb = () =>
            client.app.findFirstOrThrow({
                where: { projectId: project.id, name: "web", environment: { type: "PREVIEW" } },
                include: { domains: true },
            });
        const opened = await previewWeb();
        expect(opened.domains).toHaveLength(1);
        expect(opened.protection).toBe("TEAM");
        expect((await client.app.findUniqueOrThrow({ where: { id: web.id } })).protection).toBe("NONE");

        await client.app.update({ where: { id: opened.id }, data: { protection: "NONE" } });
        const running = { environmentId: { not: environment.id } };
        await client.appDeployment.updateMany({ where: { app: running }, data: { status: "APPLIED" } });
        await client.stackDeployment.updateMany({ where: { stack: running }, data: { status: "DEPLOYED" } });
        await client.stack.updateMany({ where: running, data: { lifecycleStatus: "RUNNING" } });
        github.head = "d".repeat(40);
        await deliver("synchronize-team", "synchronize");
        expect((await previewWeb()).protection).toBe("TEAM");
    });

    it("gives forks no preview, and turning previews off deletes the open ones", async () => {
        const client = ctx.getDataAccess().client;
        const { organizationId, project, stack, installation } = await production();
        const fork = pullRequest(installation.installationId, "opened");
        fork.pull_request.head.repo.full_name = "stranger/shop";
        await githubWebhookService.handle({ deliveryId: "fork-1", event: "pull_request", payload: fork });
        expect(await client.environment.count({ where: { projectId: project.id, type: "PREVIEW" } })).toBe(0);

        await githubWebhookService.handle({
            deliveryId: "opened-2",
            event: "pull_request",
            payload: pullRequest(installation.installationId, "opened"),
        });
        await environmentPreviewService.setEnabled(organizationId, stack.id, false);

        const preview = await client.environment.findFirstOrThrow({
            where: { projectId: project.id, type: "PREVIEW" },
        });
        expect(preview.deletionRequestedAt).toBeInstanceOf(Date);
        expect(await client.app.count({ where: { environmentId: preview.id, deletionStatus: "PENDING" } })).toBe(2);
    });
});

const github = vi.hoisted(() => ({ file: "", installationId: "", commitSha: "f".repeat(40), unchanged: false }));
vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({ default: { run: vi.fn(), reconcile: vi.fn() } }));
// A new Environment gets its namespace on the Compute, which has no cluster here.
vi.mock("@/server/connections/github-app.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return {
        default: {
            ...original.default,
            assertRepositorySelection: vi.fn(async () => ({})),
            findRepository: vi.fn(async (_organizationId: string, owner: string, name: string) => ({
                githubAppInstallationId: github.installationId,
                githubRepositoryId: "42",
                githubRepositoryOwner: owner,
                githubRepositoryName: name,
                defaultBranch: "main",
            })),
            readRepositoryFile: vi.fn(async () => ({
                content: github.file,
                commitSha: github.commitSha,
                path: "fastploy.yaml",
            })),
            sameFolders: vi.fn(async () => github.unchanged),
        },
    };
});

import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import path from "node:path";
import { startFakeRegistry } from "@/__tests__/fake-registry.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { startCliLogin as deviceCode, pollCliLogin as deviceToken } from "@/api/raw/cli-device";
import { handleApiV1Request } from "@/api/v1/api-index";
import { memoryKeychain, run, tempFolder, tempRepository, testContext } from "@/cli/cli-test.fixture";
import type { Command } from "@/cli/command";
import { login, whoami } from "@/cli/commands/auth";
import { deploy, plan, status } from "@/cli/commands/deploy";
import { envList, envRequest, envSet } from "@/cli/commands/env";
import { pull, validate } from "@/cli/commands/file";
import { link } from "@/cli/commands/link";
import { metrics } from "@/cli/commands/metrics";
import type { CliContext } from "@/cli/context";
import appService from "@/server/apps/app.service";
import cliDeviceAuthorizationService from "@/server/auth/cli-device-authorization.service";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import fileStackService from "@/server/stacks/file/file-stack.service";

const ORIGIN = "http://localhost:3850";
const FILE =
    "version: 1\nservices:\n  api:\n    image: acme/whoami:v1.11.0\n    port: 80\n    public: false\n    secrets: [TOKEN]\n";

/** Fastploy in process: the REST API and the device login routes, as the CLI calls them over HTTP. */
const fastploy = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === "/api/cli/device/code") return deviceCode(request);
    if (pathname === "/api/cli/device/token") return deviceToken(request);
    return handleApiV1Request(request);
}) as typeof fetch;

describe("the fastploy CLI against Fastploy", () => {
    const ctx = createPrismaTestContext("cli");
    // The registries the plan checks images against before anything deploys.
    let registry: Server;
    beforeAll(async () => {
        registry = await startFakeRegistry({
            hosts: {
                "registry-1.docker.io": {
                    repositories: { "acme/whoami": { tags: { "v1.11.0": { ports: ["80/tcp"] } } } },
                },
                "ghcr.io": {
                    repositories: {
                        "acme/private": { private: true, tags: { "1": {} } },
                        "acme/web": { tags: { latest: {}, abc123: { revision: 1 } } },
                    },
                },
            },
        });
    });
    afterAll(() => registry.close());
    beforeEach(() => vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret"));

    it("logs in, links, plans, deploys, sets secrets and reads status the way an agent does", async () => {
        const { user, organization } = await userService.registerUser(
            `cli-${crypto.randomUUID()}@example.com`,
            "test-password",
        );
        const client = ctx.getDataAccess().client;
        const compute = await client.compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY" },
        });
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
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
        github.installationId = installation.id;
        github.file = FILE;

        const { root } = tempRepository();
        const keychain = memoryKeychain();
        let context: CliContext = testContext({ cwd: root, origin: ORIGIN, fetch: fastploy, keychain });
        const logs = (context as ReturnType<typeof testContext>).logs;
        // The person approves in the browser while the CLI waits, with the access they choose.
        let role: "FULL" | "READ" = "FULL";
        context.sleep = async () => {
            const code = [...logs.join("\n").matchAll(/shows (\w{4}-\w{4})/g)].at(-1)?.[1];
            if (code && (await cliDeviceAuthorizationService.getPending(code)))
                await cliDeviceAuthorizationService.approve(code, user.id, organization.id, { role, projectIds: [] });
        };
        const cli = (command: Command, ...args: string[]) => run(command, context, ...args);

        expect((await cli(login, "--no-browser")).text).toBe(`Logged in to ${organization.name} as ${user.email}.`);
        expect(keychain.keys[ORIGIN]).toMatch(/\S{20,}/);
        expect((await cli(whoami)).data).toMatchObject({ email: user.email, key: { role: "FULL" } });
        // The key remembers the client that used it last: the CLI, and the agent or CI running it.
        const [key] = await client.restApiKey.findMany({ where: { userId: user.id }, select: { lastUserAgent: true } });
        expect(key.lastUserAgent).toMatch(/^fastploy-cli\/\S+/);

        expect((await cli(validate)).exitCode).toBe(0);
        const linked = await cli(link, "--project", project.name, "--environment", environment.name);
        expect(linked.text).toContain(`Linked acme/shop@main to ${project.name} / ${environment.name}.`);

        // A private image no Registry connection covers stops at the plan, with the fix.
        github.file = FILE.replace("acme/whoami:v1.11.0", "ghcr.io/acme/private:1");
        const refused = await cli(plan);
        expect(refused.exitCode).toBe(1);
        expect(refused.text).toContain(
            "! blocked   api\n      Fastploy can't pull ghcr.io/acme/private:1. It is private or doesn't exist: check the name, or add a Registry connection for ghcr.io with a classic token that has read:packages.",
        );
        await expect(cli(deploy, "--yes")).rejects.toMatchObject({ code: "blocked", exitCode: 1 });
        github.file = FILE;

        expect((await cli(plan)).text).toContain("+ new       api");
        await expect(cli(deploy)).rejects.toMatchObject({ code: "confirmation_required", exitCode: 2 });
        await expect(cli(deploy, "--yes")).rejects.toMatchObject({
            code: "missing_secrets",
            details: { missingSecrets: [{ service: "api", names: ["TOKEN"] }] },
        });

        const request = await cli(envRequest, "TOKEN", "--service", "api");
        expect(request.data).toMatchObject({
            names: ["TOKEN"],
            set: [],
            url: expect.stringContaining("/variable-requests/"),
        });
        context = { ...context, readStdin: async () => "s3cret" };
        await cli(envSet, "TOKEN", "--service", "api");
        expect((await cli(envList, "--service", "api")).data).toMatchObject({ names: ["TOKEN"] });

        const started = await cli(deploy, "--yes", "--no-wait");
        expect(started.text).toContain("Deploying fffffff to");
        const deploying = await cli(status, "--commit", "fffffff");
        expect(deploying).toMatchObject({ exitCode: 1, text: "fffffff is deploying: PENDING." });
        expect((await cli(status)).data).toMatchObject({
            services: [{ name: "api" }],
            latestDeployment: { status: "PENDING" },
        });

        // A second Environment follows the file next to the first, which stays the repository's default.
        const staging = await cli(link, "--project", project.name, "--environment", "Staging", "--create");
        expect(staging.data).toMatchObject({ linkFile: "kept", environment: { name: "Staging", slug: "staging" } });
        const linkFile = JSON.parse(await readFile(path.join(root, ".fastploy", "link.json"), "utf8"));
        expect(linkFile).toMatchObject({ environmentId: environment.id });
        expect((await cli(plan, "--environment", "staging")).text).toContain(
            "api: TOKEN. Run fastploy env request TOKEN --service api --environment staging and send the link to a person, or set each at a terminal with fastploy env set NAME --service api --environment staging.",
        );
        expect((await cli(status)).data).toMatchObject({ environment: { name: environment.name } });

        await cli(pull, "--force");
        const exported = await readFile(path.join(root, "fastploy.yaml"), "utf8");
        expect(exported).toContain("image: acme/whoami:v1.11.0");
        expect(exported).toContain("TOKEN");
        expect(exported).not.toContain("s3cret");

        // The Stack runner is mocked, so the deployment started above never ends: end it as the runner would,
        // since deploy first waits for a running deployment.
        await client.stackDeployment.updateMany({
            where: { stack: { environmentId: environment.id } },
            data: { status: "DEPLOYED" },
        });

        // In a folder without a repository: the Apps of the same Environment, by flags and then by its own link.
        const folder = tempFolder();
        context = { ...context, cwd: folder };
        const named = ["--project", project.name, "--environment", environment.name];
        await appService.save({
            name: "worker",
            projectId: project.id,
            environmentId: environment.id,
            sourceType: "CONTAINER",
            containerImageSource: "acme/whoami:v1.11.0",
            replicas: 1,
        });
        await cli(envSet, "QUEUE", "--service", "worker", ...named);
        await expect(cli(envSet, "QUEUE", "--service", "wroker", ...named)).rejects.toThrow("api, worker");
        expect((await cli(link, ...named)).text).toContain(`Linked this folder to ${project.name}`);
        expect((await cli(envList, "--service", "worker")).data).toMatchObject({ names: ["QUEUE"] });
        expect(await readFile(path.join(folder, ".fastploy", "link.json"), "utf8")).toContain(environment.id);
        context = { ...context, cwd: root };

        // A key that may only read is refused with the exit code that means "not allowed".
        role = "READ";
        await cli(login, "--no-browser");
        expect((await cli(whoami)).data).toMatchObject({ key: { role: "READ" } });
        await expect(cli(deploy, "--yes")).rejects.toMatchObject({
            code: "forbidden",
            exitCode: 3,
            message: "This API key can only read.",
        });

        // Reading a service's usage needs only that: an agent finds what to fix with a read key.
        const api = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "api" } });
        await client.appMetric.create({
            data: {
                appId: api.id,
                resolution: "MINUTE",
                at: new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000),
                cpuCores: 0.1,
                cpuCoresMax: 0.1,
                memoryBytes: 64 * 1024 ** 2,
                memoryBytesMax: 64 * 1024 ** 2,
                networkInBytesPerSecond: 0,
                networkOutBytesPerSecond: 0,
                replicas: 1,
                restarts: 2,
                volumeUsedBytes: null,
                requests: null,
                responses2xx: null,
                responses3xx: null,
                responses4xx: null,
                responses5xx: null,
                responseSecondsSum: null,
                responseP95Seconds: null,
            },
        });
        const usage = await cli(metrics, "api", "--range", "live");
        expect(usage.data).toMatchObject({
            service: "api",
            range: "live",
            summary: { points: 1, memory: { nowBytes: 64 * 1024 ** 2 }, restarts: 2, requests: null },
            findings: [expect.objectContaining({ kind: "restarts", level: "warn" }), expect.anything()],
        });
        expect(usage.text).toContain("Memory     now 64 MB");
    }, 60_000);

    it("deploys the image CI built with a deploy key, builds nothing else, and promotes the tag to another Environment", async () => {
        const { user, organization } = await userService.registerUser(
            `cli-ci-${crypto.randomUUID()}@example.com`,
            "test-password",
        );
        const client = ctx.getDataAccess().client;
        const compute = await client.compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY" },
        });
        const { project, environment: production } = await createTestProjectAndEnvironment(
            "Shop",
            organization.id,
            compute.id,
        );
        const staging = await client.environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                projectId: project.id,
                computeId: compute.id,
                name: "Staging",
                slug: "staging",
                type: "STAGING",
            },
        });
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
        github.file =
            "version: 1\nservices:\n  web:\n    image: ghcr.io/acme/web\n    port: 80\n    public: false\n  worker:\n    command: yarn worker\n";
        const link = (environmentId: string) =>
            fileStackService.link(organization.id, {
                projectId: project.id,
                environmentId,
                githubAppInstallationId: installation.id,
                githubRepositoryId: "42",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "shop",
                gitBranch: "main",
                autoDeploy: false,
            });
        const stagingStack = await link(staging.id);
        const productionStack = await link(production.id);
        // CI holds a deploy key limited to the Project, set as FASTPLOY_TOKEN.
        const key = await restApiKeyService.create(user.id, organization.id, {
            name: "GitHub Actions",
            role: "DEPLOY",
            projectIds: [project.id],
        });
        const { root } = tempRepository({ projectId: project.id, environmentId: staging.id });
        const context = testContext({ cwd: root, origin: ORIGIN, fetch: fastploy, env: { FASTPLOY_TOKEN: key } });
        const cli = (command: Command, ...args: string[]) => run(command, context, ...args);
        // The runner is mocked: finish each deployment as it would.
        const finish = async () => {
            await client.appDeployment.updateMany({ where: {}, data: { status: "APPLIED" } });
            await client.stackDeployment.updateMany({ where: {}, data: { status: "DEPLOYED" } });
            await client.stack.updateMany({ where: {}, data: { lifecycleStatus: "RUNNING" } });
        };
        const deployed = async (stackId: string) => {
            const latest = await client.stackDeployment.findFirstOrThrow({
                where: { stackId },
                orderBy: { createdAt: "desc" },
                include: { apps: { include: { stackMember: true } } },
            });
            return latest.apps.map(({ stackMember }) => stackMember.serviceName).sort();
        };

        await cli(deploy, "--yes", "--no-wait");
        expect(await deployed(stagingStack.id)).toEqual(["web", "worker"]);
        await finish();

        // No --yes: a new tag needs nobody's confirmation, and the worker built from the repository keeps running.
        const ci = await cli(deploy, "--image", "web=ghcr.io/acme/web:abc123", "--no-wait", "--json");
        expect(ci.data).toMatchObject({
            plan: {
                services: [
                    { service: "web", action: "update", tagOnly: true, image: { deploys: "ghcr.io/acme/web:abc123" } },
                    { service: "worker", action: "unchanged" },
                ],
            },
        });
        expect(await deployed(stagingStack.id)).toEqual(["web"]);
        await finish();

        await expect(cli(deploy, "--image", "web=ghcr.io/evil/web:1")).rejects.toMatchObject({
            exitCode: 1,
            message:
                "ghcr.io/evil/web:1 is another repository than ghcr.io/acme/web. Only its tag or digest can change here.",
        });

        // Promotion: the same tag goes to Production, whose first deployment creates both services.
        await cli(deploy, "--environment", "production", "--yes", "--no-wait");
        await finish();
        const promoted = await cli(deploy, "--environment", "production", "--image", "web=abc123", "--no-wait");
        expect(promoted.text).toContain("to Production");
        expect(await deployed(productionStack.id)).toEqual(["web"]);
        const images = await client.app.findMany({ where: { name: "web" }, select: { containerImageSource: true } });
        expect(images.map(({ containerImageSource }) => containerImageSource)).toEqual([
            "ghcr.io/acme/web:abc123",
            "ghcr.io/acme/web:abc123",
        ]);
        await finish();

        // A commit that changes nothing the worker builds from deploys nothing, and still reads as live.
        github.commitSha = "e".repeat(40);
        github.unchanged = true;
        try {
            const quiet = await cli(deploy, "--no-wait", "--json");
            expect(quiet.data).toMatchObject({
                plan: {
                    services: [
                        { service: "web", action: "unchanged" },
                        { service: "worker", action: "unchanged", runs: { commit: "f".repeat(40), folders: ["."] } },
                    ],
                },
            });
            expect(await deployed(stagingStack.id)).toEqual([]);
            expect(await cli(status, "--commit", "eeeeeee")).toMatchObject({
                exitCode: 1,
                text: "eeeeeee is deploying: PENDING.",
            });
            await finish();
            expect(await cli(status, "--commit", "eeeeeee", "--wait")).toMatchObject({
                exitCode: 0,
                text: "Deployed eeeeeee to Staging.",
            });
            // The commit it replaced deployed, so its pipeline succeeded; the document says what runs now.
            expect(await cli(status, "--commit", "fffffff")).toMatchObject({
                exitCode: 0,
                text: expect.stringMatching(
                    /^Deployed fffffff to Staging, since replaced by eeeeeee, which runs now\./,
                ),
                data: { replacedBy: { commitSha: "e".repeat(40) } },
            });
        } finally {
            github.commitSha = "f".repeat(40);
            github.unchanged = false;
        }
    }, 60_000);
});

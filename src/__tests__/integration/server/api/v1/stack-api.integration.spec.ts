const github = vi.hoisted(() => ({ file: "", reachable: true, installationId: "", missing: [] as string[] }));
vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({ default: { run: vi.fn(), reconcile: vi.fn() } }));
vi.mock("@/server/connections/github-app.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return {
        default: {
            ...original.default,
            assertRepositorySelection: vi.fn(async () => ({ installation: { installationId: "145980159" } })),
            findRepository: vi.fn(async (_organizationId: string, owner: string, name: string) =>
                github.reachable
                    ? {
                          githubAppInstallationId: github.installationId,
                          githubRepositoryId: "42",
                          githubRepositoryOwner: owner,
                          githubRepositoryName: name,
                          defaultBranch: "main",
                      }
                    : undefined,
            ),
            listRepositories: vi.fn(async () => [
                { id: "42", name: "shop", fullName: "acme/shop", owner: "acme", defaultBranch: "main" },
            ]),
            readRepositoryFile: vi.fn(async (_organizationId: string, _selection: unknown, ref: string) => {
                if (github.missing.includes(ref)) {
                    const { GitHubRequestError } = await import("@/server/adapters/github-app.adapter");
                    throw new GitHubRequestError(404);
                }
                return { content: github.file, commitSha: "f".repeat(40), path: "fastploy.yaml" };
            }),
        },
    };
});
vi.mock("@/server/adapters/github-app.adapter", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return {
        ...original,
        default: {
            ...original.default,
            commitFile: vi.fn(async () => undefined),
            createPullRequest: vi.fn(async () => ({ url: "https://github.com/acme/shop/pull/9", number: 9 })),
        },
    };
});

import type { Server } from "node:http";
import { startFakeRegistry } from "@/__tests__/fake-registry.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { handleApiV1Request } from "@/api/v1/api-index";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";

describe("REST API v1 fastploy.yaml Stacks", () => {
    const ctx = createPrismaTestContext("stack-api");
    // The registries the plan checks images against before anything deploys.
    let registry: Server;
    beforeAll(async () => {
        registry = await startFakeRegistry({
            hosts: {
                "registry-1.docker.io": {
                    repositories: {
                        "acme/whoami": { tags: { "v1.11.0": { ports: ["80/tcp"] } } },
                        "library/nginx": { tags: { latest: { ports: ["80/tcp"] } } },
                    },
                },
            },
        });
    });
    afterAll(() => registry.close());
    beforeEach(() => vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret"));

    async function setup() {
        const { user, organization } = await userService.registerUser(
            `stack-api-${crypto.randomUUID()}@example.com`,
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
        const key = (options = {}) =>
            restApiKeyService.create(user.id, organization.id, { name: crypto.randomUUID(), ...options });
        return { project, environment, key };
    }

    const call = (key: string, path: string, body?: unknown) =>
        handleApiV1Request(
            new Request(`http://fastploy.test/api/v1${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                body: body === undefined ? undefined : JSON.stringify(body),
            }),
        );

    it("links, plans, applies and reports a Stack the way the CLI does", async () => {
        const { project, environment, key } = await setup();
        const admin = await key();
        github.file =
            "version: 1\nservices:\n  api:\n    image: acme/whoami:v1.11.0\n    port: 80\n    public: false\n";

        const linked = await call(admin, "/stacks", {
            environmentId: environment.id,
            repository: { owner: "acme", name: "shop" },
        });
        expect(linked.status).toBe(200);
        const stack = await linked.json();
        expect(stack).toMatchObject({
            projectId: project.id,
            environmentId: environment.id,
            environment: { name: environment.name, slug: environment.slug },
            repository: { owner: "acme", name: "shop", branch: "main", path: "fastploy.yaml" },
            autoDeploy: true,
            services: [],
            latestDeployment: null,
        });
        expect((await (await call(admin, `/environments/${environment.id}/stack`)).json()).id).toBe(stack.id);

        const preview = await (
            await call(admin, `/stacks/${stack.id}/plan`, { file: "version: 1\nservices: {}\n" })
        ).json();
        expect(preview).toMatchObject({ status: "INVALID" });
        const plan = await (await call(admin, `/stacks/${stack.id}/plan`, {})).json();
        expect(plan).toMatchObject({
            status: "READY",
            commitSha: "f".repeat(40),
            services: [{ service: "api", action: "create" }],
        });
        expect((await (await call(admin, `/plans/${plan.id}`)).json()).id).toBe(plan.id);

        const applied = await (await call(admin, `/plans/${plan.id}/apply`, {})).json();
        expect(applied).toMatchObject({ waitingForSecrets: false, changed: ["api"] });
        const deployment = await (await call(admin, `/stack-deployments/${applied.stackDeploymentId}`)).json();
        expect(deployment).toMatchObject({
            status: "PENDING",
            commitSha: "f".repeat(40),
            services: [{ name: "api", status: "PENDING", urls: [] }],
        });
        const stored = await ctx
            .getDataAccess()
            .client.stackDeployment.findUniqueOrThrow({ where: { id: applied.stackDeploymentId } });
        expect(stored.trigger).toBe("CLI");
        const forCommit = await (await call(admin, `/stacks/${stack.id}/deployments?commit=fffffff`)).json();
        expect(forCommit.map(({ id }: { id: string }) => id)).toEqual([applied.stackDeploymentId]);
        expect(await (await call(admin, `/stacks/${stack.id}/deployments?commit=${"e".repeat(40)}`)).json()).toEqual(
            [],
        );
        expect((await call(admin, `/stacks/${stack.id}/deployments`)).status).toBe(200);

        // Once a later commit deploys, the earlier one says it was replaced; a failed later one replaces nothing.
        const client = ctx.getDataAccess().client;
        await client.stackDeployment.update({ where: { id: applied.stackDeploymentId }, data: { status: "DEPLOYED" } });
        const release = await client.stackRelease.findUniqueOrThrow({ where: { id: stored.releaseId } });
        const { id: _id, createdAt: _createdAt, ...copy } = release;
        const later = async (status: string, version: number) => {
            const next = await client.stackRelease.create({
                data: { ...copy, version, sourceCommitSha: "e".repeat(40) },
            });
            return client.stackDeployment.create({
                data: {
                    stackId: stack.id,
                    releaseId: next.id,
                    status,
                    finishedAt: new Date("2026-09-29T10:00:00Z"),
                },
            });
        };
        await later("ERROR", release.version + 1);
        const replacedBy = async () =>
            (await (await call(admin, `/stacks/${stack.id}/deployments?commit=fffffff`)).json())[0].replacedBy;
        expect(await replacedBy()).toBeNull();
        const replacement = await later("DEPLOYED", release.version + 2);
        expect(await replacedBy()).toEqual({
            id: replacement.id,
            commitSha: "e".repeat(40),
            finishedAt: "2026-09-29T10:00:00.000Z",
        });

        const exported = await (await call(admin, `/environments/${environment.id}/export`)).json();
        expect(exported.yaml).toContain("image: acme/whoami:v1.11.0");
        expect(exported.gaps).toEqual([]);
    });

    it("keeps readers to reading, and refuses repositories Fastploy cannot reach", async () => {
        const { environment, key } = await setup();
        const admin = await key();
        const reader = await key({ role: "READ" });
        github.file = "version: 1\nservices:\n  api: { image: nginx, public: false }\n";
        const stack = await (
            await call(admin, "/stacks", { environmentId: environment.id, repository: { owner: "acme", name: "shop" } })
        ).json();

        expect((await call(reader, `/stacks/${stack.id}`)).status).toBe(200);
        const refused = await call(reader, `/stacks/${stack.id}/plan`, {});
        expect(refused.status).toBe(403);
        expect((await refused.json()).detail).toBe("This API key can only read.");
        expect(
            (await call(reader, "/stacks", { environmentId: environment.id, repository: { owner: "a", name: "b" } }))
                .status,
        ).toBe(403);

        github.reachable = false;
        const other = await setup();
        const unreachable = await call(await other.key(), "/stacks", {
            environmentId: other.environment.id,
            repository: { owner: "acme", name: "private" },
        });
        github.reachable = true;
        expect((await unreachable.json()).detail).toBe(
            "Fastploy's GitHub App cannot reach acme/private. Install it on that repository in Settings > Integrations, then link again.",
        );
        expect((await call(admin, "/stacks/00000000-0000-4000-8000-000000000000")).status).toBe(404);
        expect((await call(admin, "/environments/missing/stack")).status).toBe(404);
        expect((await call(admin, "/environments/missing/export")).status).toBe(404);
        expect(
            (await call(admin, "/stacks", { environmentId: "missing", repository: { owner: "a", name: "b" } })).status,
        ).toBe(404);
    });

    it("overrides fields, writes them back, sets missing secrets and exports, as the dashboard does", async () => {
        const { environment, key } = await setup();
        const admin = await key();
        const deployer = await key({ role: "DEPLOY" });
        github.file =
            "version: 1\nservices:\n  api:\n    image: nginx\n    public: false\n    replicas: 2 # two\n    secrets: [TOKEN]\n";
        const stack = await (
            await call(admin, "/stacks", {
                environmentId: environment.id,
                repository: { owner: "acme", name: "shop" },
                autoDeploy: false,
            })
        ).json();
        const plan = await (await call(admin, `/stacks/${stack.id}/plan`, {})).json();
        expect(plan.missingSecrets).toEqual([{ service: "api", names: ["TOKEN"] }]);
        await call(admin, `/plans/${plan.id}/apply`, {});
        const { appId } = (await (await call(admin, `/stacks/${stack.id}`)).json()).services[0];

        expect((await call(deployer, `/apps/${appId}/file-overrides`, { fields: ["replicas"] })).status).toBe(403);
        const overridden = await call(admin, `/apps/${appId}/file-overrides`, { fields: ["replicas"] });
        expect(await overridden.json()).toEqual({ overriddenFields: ["replicas"] });
        expect((await call(admin, `/apps/${appId}/file-overrides`, { fields: ["routes"] })).status).toBe(400);

        const proposal = await call(admin, `/apps/${appId}/file-proposals`, { fields: ["replicas"], mode: "remove" });
        expect(await proposal.json()).toEqual({
            kind: "pull-request",
            url: "https://github.com/acme/shop/pull/9",
            number: 9,
        });
        expect(
            (await call(admin, `/apps/${appId}/file-proposals`, { fields: ["replicas"], mode: "move" })).status,
        ).toBe(422);
        // The override saved nothing new yet, so there is nothing to write back.
        expect((await (await call(admin, `/stacks/${stack.id}/file-proposals`, {})).json()).detail).toBe(
            "fastploy.yaml already says this.",
        );

        const secret = await call(admin, `/stacks/${stack.id}/secrets`, {
            service: "api",
            name: "TOKEN",
            value: "t0ken",
        });
        expect(secret.status).toBe(200);
        expect((await (await call(admin, `/stacks/${stack.id}/plan`, {})).json()).missingSecrets).toEqual([]);
        expect(
            (await call(deployer, `/stacks/${stack.id}/secrets`, { service: "api", name: "TOKEN", value: "x" })).status,
        ).toBe(403);

        const exists = await call(admin, `/environments/${environment.id}/export/pull-request`, {
            repository: { owner: "acme", name: "shop" },
        });
        expect((await exists.json()).detail).toBe(
            "acme/shop already has fastploy.yaml on main. Link Production to it instead.",
        );
        github.missing = ["main"];
        const exported = await call(admin, `/environments/${environment.id}/export/pull-request`, {
            repository: { owner: "acme", name: "shop" },
        });
        github.missing = [];
        expect((await exported.json()).kind).toBe("pull-request");
        github.reachable = false;
        const unreachable = await call(admin, `/environments/${environment.id}/export/pull-request`, {
            repository: { owner: "acme", name: "private" },
        });
        github.reachable = true;
        expect((await unreachable.json()).detail).toContain("cannot reach acme/private");
        expect(
            (await call(admin, "/environments/missing/export/pull-request", { repository: { owner: "a", name: "b" } }))
                .status,
        ).toBe(404);
    });

    it("turns pull request previews on and off, for keys with full access only", async () => {
        const { environment, key } = await setup();
        const admin = await key();
        const deployer = await key({ role: "DEPLOY" });
        github.file = "version: 1\nservices:\n  api: { image: nginx, public: false }\n";
        const stack = await (
            await call(admin, "/stacks", { environmentId: environment.id, repository: { owner: "acme", name: "shop" } })
        ).json();
        expect(stack.previews).toBe(false);

        expect((await call(deployer, `/stacks/${stack.id}/previews`, { enabled: true })).status).toBe(403);
        const enabled = await call(admin, `/stacks/${stack.id}/previews`, { enabled: true });
        expect(enabled.status).toBe(200);
        expect((await enabled.json()).previews).toBe(true);
        expect((await (await call(admin, `/stacks/${stack.id}/previews`, { enabled: false })).json()).previews).toBe(
            false,
        );
        expect((await call(admin, `/stacks/${stack.id}/previews`, { enabled: "yes" })).status).toBe(422);
    });
});

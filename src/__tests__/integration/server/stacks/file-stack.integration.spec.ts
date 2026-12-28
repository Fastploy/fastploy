const github = vi.hoisted(() => ({
    file: "",
    commitSha: "a".repeat(40),
    checks: [] as unknown[],
    missing: false,
    /** Folders the same at every commit; any other folder changed. */
    unchanged: [] as string[],
    compared: [] as { commits: [string, string]; folders: string[] }[],
}));
vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({ default: { run: vi.fn(), reconcile: vi.fn() } }));
/** The Compute's public addresses, and what public DNS answers for each hostname. */
const dns = vi.hoisted(() => ({ compute: [] as string[], answers: {} as Record<string, string[]> }));
vi.mock("@/server/compute/entrance.utils", () => ({ entranceAddresses: vi.fn(async () => dns.compute) }));
vi.mock("@/server/adapters/domain-dns.adapter", () => ({
    default: {
        addresses: vi.fn(async (name: string) => ({ ipv4: dns.answers[name] ?? [], ipv6: [] })),
        cnames: vi.fn(async () => []),
        authoritativeCnames: vi.fn(async () => []),
    },
}));
vi.mock("@/server/connections/github-app.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return {
        default: {
            ...original.default,
            assertRepositorySelection: vi.fn(async () => ({})),
            readRepositoryFile: vi.fn(async () => {
                if (github.missing) throw new Error("Not Found");
                return { content: github.file, commitSha: github.commitSha, path: "fastploy.yaml" };
            }),
            createCheckRun: vi.fn(async (_organizationId: string, _selection: unknown, check: unknown) => {
                github.checks.push(check);
            }),
            sameFolders: vi.fn(
                async (_organizationId: string, _selection: unknown, commits: [string, string], folders: string[]) => {
                    github.compared.push({ commits, folders });
                    return folders.every((folder) => github.unchanged.includes(folder));
                },
            ),
        },
    };
});

import type { Server } from "node:http";
import {
    type FakeImage,
    type FakeRegistryState,
    fakeImageDigest,
    setFakeRegistry,
    startFakeRegistry,
} from "@/__tests__/fake-registry.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { GitHubRequestError } from "@/server/adapters/github-app.adapter";
import appService from "@/server/apps/app.service";
import appDeletionService from "@/server/apps/app-deletion.service";
import { AppTemplateUtils } from "@/server/apps/app-template.utils";
import appVariablesService from "@/server/apps/app-variables.service";
import githubAppService from "@/server/connections/github-app.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";

import netConfigService from "@/server/runtime/net-config.service";
import fileApplyService from "@/server/stacks/file/file-apply.service";
import fileExportService from "@/server/stacks/file/file-export.service";
import fileStackService from "@/server/stacks/file/file-stack.service";
import stackService from "@/server/stacks/stack.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import { ConflictException } from "@/shared/model/service.exception.model";
import { parseFastployFile } from "@/shared/utils/fastploy-file.utils";
import type stackDeploymentRunnerModule from "@/worker/jobs/stack-deployment-runner.service";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

const file = (overrides = "") => `version: 1
services:
  web:
    public: false
    port: 3000
    replicas: 2
    env:
      DATABASE_URL: ${ref("db.DATABASE_URL")}
      MODE: production
    secrets: [STRIPE_SECRET_KEY]
    healthcheck: { path: /health }
  db:
    database: postgres
    volume: 20GB
${overrides}`;

const webImage: FakeImage = { ports: ["3000/tcp"], revision: 1 };
const registries = (web: FakeImage = webImage): FakeRegistryState => ({
    hosts: {
        "registry-1.docker.io": {
            repositories: {
                "library/busybox": { tags: { latest: {} } },
                "library/nginx": { tags: { latest: { ports: ["80/tcp"] } } },
            },
        },
        "ghcr.io": {
            username: "octo",
            password: "ghp_good",
            repositories: {
                "acme/web": {
                    private: true,
                    tags: { latest: web, abc123: { revision: 2 }, "1.0": { revision: 3 }, "2.0": { revision: 4 } },
                },
            },
        },
    },
});

describe("fastploy.yaml Stacks", () => {
    const ctx = createPrismaTestContext("file-stack");
    let registry: Server;
    beforeAll(async () => {
        registry = await startFakeRegistry(registries());
    });
    beforeEach(() => setFakeRegistry(registries()));
    afterAll(() => registry.close());

    /** GHCR credentials that can pull the fake registry's private acme images. */
    const connectGhcr = (organizationId: string) =>
        ctx.getDataAccess().client.containerRegistryConnection.create({
            data: {
                organizationId,
                name: "GHCR acme",
                provider: "GHCR",
                registryHost: "ghcr.io/acme",
                username: "octo",
                encryptedPassword: CryptoUtils.encrypt("ghp_good"),
            },
        });

    async function linked() {
        const { organization, compute } = await createTestOrganizationAndCompute("file");
        const { project, environment } = await createTestProjectAndEnvironment("file", organization.id, compute.id);
        const installation = await ctx.getDataAccess().client.gitHubAppInstallation.create({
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
        return { organizationId: organization.id, environment, stack };
    }

    it("plans, applies without deploying while a secret is missing, then deploys what was created and what builds from the repository", async () => {
        const { organizationId, environment, stack } = await linked();
        expect(stack).toMatchObject({ configurationMode: "FILE", sourcePath: "fastploy.yaml", autoDeploy: true });
        await expect(
            fileStackService.link(organizationId, { ...stack, projectId: stack.projectId } as never),
        ).rejects.toThrow("already follows a fastploy.yaml");

        github.file = file();
        const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(plan).toMatchObject({
            status: "READY",
            commitSha: github.commitSha,
            missingSecrets: [{ service: "web", names: ["STRIPE_SECRET_KEY"] }],
            secretSource: "fastploy",
        });
        expect(plan.services.map(({ service, action }) => [service, action])).toEqual([
            ["web", "create"],
            ["db", "create"],
        ]);
        const draft = await ctx.getDataAccess().client.stackDraft.findUniqueOrThrow({ where: { id: plan.id } });
        expect(draft.encryptedSourceYaml).not.toContain("DATABASE_URL");

        const first = await fileStackService.apply(organizationId, plan.id);
        expect(first).toMatchObject({ waitingForSecrets: true });
        expect(first.stackDeploymentId).toBeUndefined();
        const client = ctx.getDataAccess().client;
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        const db = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "db" } });
        expect(web).toMatchObject({
            sourceType: "GITHUB",
            gitBranch: "main",
            replicas: 2,
            healthChechHttpGetPath: "/health",
        });
        expect(EnvVarUtils.decrypt(web.encryptedVariables)).toEqual({
            DATABASE_URL: ref("db.DATABASE_URL"),
            MODE: "production",
        });
        expect(db.appType).toBe("POSTGRES");
        expect((await client.appVolume.findFirstOrThrow({ where: { appId: db.id } })).size).toBe(20 * 1_024);
        const members = await client.stackMember.findMany({
            where: { stackId: stack.id },
            orderBy: { serviceName: "asc" },
        });
        expect(members.map(({ serviceName }) => serviceName)).toEqual(["db", "web"]);
        expect(JSON.parse(members[1].managedFields)).toEqual(
            expect.arrayContaining(["replicas", "env.MODE", "appPorts"]),
        );

        await appVariablesService.setValues(web.id, { STRIPE_SECRET_KEY: "sk_test_value" });
        const ready = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(ready.missingSecrets).toEqual([]);
        expect(ready.services.every(({ action }) => action === "unchanged")).toBe(true);
        const deployed = await fileStackService.apply(organizationId, ready.id);
        const children = await client.stackDeploymentApp.findMany({
            where: { stackDeploymentId: deployed.stackDeploymentId },
        });
        // db was created while web waited for its secret, and never deployed; it deploys now too.
        expect(children.map(({ appId }) => appId).sort()).toEqual([db.id, web.id].sort());
        const snapshot = await appService.getExtendedForSnapshot(web.id);
        expect(snapshot.environment.serviceVariables?.db.DATABASE_URL).toMatch(
            /^postgresql:\/\/postgresuser:.+@db:5432\/postgresdb$/,
        );

        await expect(appService.save({ id: web.id, replicas: 3 })).rejects.toThrow(
            "Replicas are managed by fastploy.yaml in Stack shop. Change replicas in the file instead.",
        );
        await appService.save({ id: web.id, memoryLimit: 512 });
        await expect(stackService.assertVariablesEditable(organizationId, web.id, ["MODE"])).rejects.toThrow(
            "MODE is set by fastploy.yaml for web. Change it in the file.",
        );
        await stackService.assertVariablesEditable(organizationId, web.id, ["STRIPE_SECRET_KEY"]);
        await expect(appDeletionService.deleteById(web.id)).rejects.toThrow("fastploy.yaml declares web");
    });

    it("applies a running database's pooler and extensions without deploying it again", async () => {
        const prepare = vi.spyOn(fileApplyService, "prepareDatabase").mockResolvedValue();
        const { organizationId, environment, stack } = await linked();
        const client = ctx.getDataAccess().client;
        const planAndApply = async () =>
            fileStackService.apply(
                organizationId,
                (await fileStackService.planFromGitHub(organizationId, stack.id)).id,
            );
        github.file = file();
        await planAndApply();
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        const db = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "db" } });
        await appVariablesService.setValues(web.id, { STRIPE_SECRET_KEY: "set" });
        await planAndApply();
        // The runner is mocked: finish its deployment as it would.
        await client.appDeployment.updateMany({ where: { appId: db.id }, data: { status: "APPLIED" } });
        await client.stackDeployment.updateMany({ where: { stackId: stack.id }, data: { status: "DEPLOYED" } });
        await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });

        github.file = file("    pooler: { size: 30 }\n    extensions: [vector]\n");
        const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(plan.services.find(({ service }) => service === "db")).toEqual({
            service: "db",
            action: "update",
            changes: ["pooler: false → true", "pooler size: 20 → 30", "extension vector added"],
            live: true,
        });
        const applied = await fileStackService.apply(organizationId, plan.id);
        const deployed = await client.stackDeploymentApp.findMany({
            where: { stackDeploymentId: applied.stackDeploymentId },
        });
        // web builds from the repository and deploys; db keeps running.
        expect(deployed.map(({ appId }) => appId)).toEqual([web.id]);
        expect(prepare).toHaveBeenCalledExactlyOnceWith(db.id, ["vector"]);
        expect(await client.app.findUniqueOrThrow({ where: { id: db.id } })).toMatchObject({
            connectionPooling: true,
            connectionPoolSize: 30,
        });
        const member = await client.stackMember.findFirstOrThrow({ where: { appId: db.id } });
        expect(JSON.parse(member.managedFields)).toEqual(
            expect.arrayContaining(["connectionPooling", "connectionPoolSize", "extensions.vector"]),
        );
        await expect(appService.save({ id: db.id, connectionPooling: false })).rejects.toThrow(
            "Connection pooling is managed by fastploy.yaml in Stack shop. Change pooler in the file instead.",
        );
        const again = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(again.services.find(({ service }) => service === "db")?.action).toBe("unchanged");
        // Every apply makes sure the extensions exist, which repairs a setup that failed after a deployment.
        await client.stackDeployment.updateMany({ where: { stackId: stack.id }, data: { status: "DEPLOYED" } });
        await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });
        prepare.mockClear();
        await fileStackService.apply(organizationId, again.id);
        expect(prepare).toHaveBeenCalledExactlyOnceWith(db.id, ["vector"]);
        prepare.mockRestore();
    });

    /** The runner is mocked: ends its deployment as it would. */
    async function finishDeployment(stackId: string, environmentId: string) {
        const client = ctx.getDataAccess().client;
        await client.appDeployment.updateMany({ where: { app: { environmentId } }, data: { status: "APPLIED" } });
        await client.stackDeployment.updateMany({ where: { stackId }, data: { status: "DEPLOYED" } });
        await client.stack.update({ where: { id: stackId }, data: { lifecycleStatus: "RUNNING" } });
    }

    it("applies a running App's protection at once, without deploying it again", async () => {
        const applyAccess = vi.spyOn(appService, "applyAccess");
        const execution = vi.spyOn(appService, "getExtendedForExecution");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const { organizationId, environment, stack } = await linked();
        const client = ctx.getDataAccess().client;
        const site = (protection: string) =>
            `version: 1\nservices:\n  site:\n    image: nginx\n    protection: ${protection}\n`;
        const planAndApply = async () => {
            const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
            return { plan, applied: await fileStackService.apply(organizationId, plan.id) };
        };
        try {
            github.file = site("none");
            await planAndApply();
            // The runner is mocked: finish its deployment as it would.
            await client.appDeployment.updateMany({
                where: { app: { environmentId: environment.id } },
                data: { status: "APPLIED" },
            });
            await client.stackDeployment.updateMany({ where: { stackId: stack.id }, data: { status: "DEPLOYED" } });
            await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });
            const app = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "site" } });
            applyAccess.mockClear();

            github.file = site("team");
            const { plan, applied } = await planAndApply();
            expect(plan.services[0]).toMatchObject({ service: "site", live: true });
            expect(applied.stackDeploymentId).toBeUndefined();
            expect((await client.app.findUniqueOrThrow({ where: { id: app.id } })).protection).toBe("TEAM");
            // The Servers fetch the new proxy document at once.
            expect(applyAccess).toHaveBeenCalledExactlyOnceWith(app.id);

            // A Compute that does not answer leaves it to the Servers' next poll.
            execution.mockRejectedValueOnce(new Error("Compute offline"));
            github.file = site("none");
            await planAndApply();
            expect((await client.app.findUniqueOrThrow({ where: { id: app.id } })).protection).toBe("NONE");
            expect(warn).toHaveBeenCalledWith("[Access] Applying deferred", app.id, "Compute offline");
        } finally {
            applyAccess.mockRestore();
            execution.mockRestore();
            warn.mockRestore();
        }
    });

    it("creates a database at the file's size, also below its template's, and then only grows it", async () => {
        const { organizationId, environment, stack } = await linked();
        const client = ctx.getDataAccess().client;
        // Only PostgreSQL has a floor in the file; a Redis Volume below the dashboard's 1 GB is created as written.
        github.file =
            "version: 1\nservices:\n  search: { database: postgres, volume: 4GB }\n  cache: { database: redis, volume: 256MB }\n";
        await fileStackService.apply(
            organizationId,
            (await fileStackService.planFromGitHub(organizationId, stack.id)).id,
        );
        const sizeOf = async (name: string) => {
            const app = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name } });
            return (await client.appVolume.findFirstOrThrow({ where: { appId: app.id } })).size;
        };
        expect(await sizeOf("search")).toBe(4_096);
        expect(await sizeOf("cache")).toBe(256);
        const again = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(again.services).toEqual([
            { service: "search", action: "unchanged", changes: [] },
            { service: "cache", action: "unchanged", changes: [] },
        ]);
    });

    it("grows the Volumes of a running database and App live, without deploying either", async () => {
        const { organizationId, environment, stack } = await linked();
        const client = ctx.getDataAccess().client;
        const sized = (volume: string, max: string) =>
            `version: 1\nservices:\n  db: { database: postgres, volume: ${volume}, volumeMax: ${max} }\n  site:\n    image: nginx\n    public: false\n    volumes: [{ path: /data, size: ${volume}, max: ${max} }]\n`;
        const planAndApply = async () => {
            const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
            return { plan, applied: await fileStackService.apply(organizationId, plan.id) };
        };
        github.file = sized("2GB", "10GB");
        await planAndApply();
        const server = await client.computeNode.create({
            data: {
                computeId: environment.computeId,
                name: "server-1",
                status: "ACTIVE",
                identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                sealingPublicKey: `age1${crypto.randomUUID()}`,
                roles: ["general", "database"],
            },
        });
        const inEnvironment = { app: { environmentId: environment.id } };
        await finishDeployment(stack.id, environment.id);
        await client.appVolume.updateMany({
            where: inEnvironment,
            data: { state: "READY", imageSize: 2_048, serverId: server.id },
        });
        const deployments = await client.appDeployment.count({ where: inEnvironment });

        github.file = sized("4GB", "20GB");
        const { plan, applied } = await planAndApply();
        expect(plan.services).toMatchObject([
            { service: "db", action: "update", live: true },
            { service: "site", action: "update", live: true },
        ]);
        expect(applied.stackDeploymentId).toBeUndefined();
        expect(await client.appDeployment.count({ where: inEnvironment })).toBe(deployments);
        const volumes = await client.appVolume.findMany({
            where: inEnvironment,
            select: { size: true, maxSize: true, state: true },
        });
        // RESIZING is the work the Volume's Server takes while its Replicas run.
        const grown = { size: 4_096, maxSize: 20_480, state: "RESIZING" };
        expect(volumes).toEqual([grown, grown]);
    });

    it("refuses services that wait for each other through references, before anything deploys", async () => {
        const { organizationId, stack } = await linked();
        github.file = `version: 1\nservices:\n  web: { image: nginx, env: { API: "${ref("api.HOST")}" } }\n  api: { image: nginx, depends_on: [web] }\n`;
        expect(await fileStackService.planFromGitHub(organizationId, stack.id)).toMatchObject({
            status: "INVALID",
            issues: [
                {
                    path: "services.web",
                    message:
                        "web cannot deploy. These services wait for each other: web → api → web. Remove one reference or depends_on.",
                },
            ],
        });
    });

    it("creates ClickHouse from its template and backs it up to Fastploy Backups", async () => {
        vi.stubEnv("FP_BACKUPS_R2_ACCOUNT_ID", "account");
        vi.stubEnv("FP_BACKUPS_R2_BUCKET", "fastploy-backups");
        vi.stubEnv("FP_BACKUPS_R2_ACCESS_KEY_ID", "parent");
        vi.stubEnv("FP_BACKUPS_R2_SECRET_ACCESS_KEY", "secret");
        try {
            const { organizationId, environment, stack } = await linked();
            const client = ctx.getDataAccess().client;
            github.file = "version: 1\nservices:\n  events: { database: clickhouse, volume: 4GB }\n";
            const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
            expect(plan.services[0].changes).toContain("backups 0 3 * * * UTC, keep 7, to Fastploy Backups");
            await fileStackService.apply(organizationId, plan.id);
            const events = await client.app.findFirstOrThrow({
                where: { environmentId: environment.id, name: "events" },
                include: { appPorts: true, appVolumes: true, appFileMounts: true, backupPolicies: true },
            });
            expect(events).toMatchObject({
                appType: "CLICKHOUSE",
                containerImageSource: expect.stringMatching(/^clickhouse\/clickhouse-server:26\.8\.\d+\.\d+@sha256:/),
                appVolumes: [expect.objectContaining({ containerMountPath: "/var/lib/clickhouse", size: 4_096 })],
                appFileMounts: expect.arrayContaining([
                    expect.objectContaining({ containerMountPath: "/etc/clickhouse-server/config.d/fastploy.xml" }),
                    expect.objectContaining({ containerMountPath: "/etc/clickhouse-server/users.d/fastploy.xml" }),
                ]),
                backupPolicies: [expect.objectContaining({ databaseEngine: "CLICKHOUSE", databaseVersion: "26.8" })],
            });
            expect(events.appPorts.map(({ port }) => port).sort()).toEqual([8123, 9000]);
            // The App uses `default`, which the server creates itself; CLICKHOUSE_DB would start the image's
            // temporary server on first start.
            const variables = EnvVarUtils.decrypt(events.encryptedVariables);
            expect(Object.keys(variables).sort()).toEqual([
                "CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT",
                "CLICKHOUSE_PASSWORD",
                "CLICKHOUSE_USER",
            ]);
            expect(AppTemplateUtils.getDatabaseModelFromApp({ ...events, variables }).databaseName).toBe("default");
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("refuses blocked, invalid and stale plans, and releases services the file drops", async () => {
        const { organizationId, environment, stack } = await linked();
        github.file = file(`  worker:
    public: false
    image: busybox
    command: sleep infinity
`);
        const first = await fileStackService.planFromGitHub(organizationId, stack.id);
        await fileStackService.apply(organizationId, first.id);
        const client = ctx.getDataAccess().client;
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        await appVariablesService.setValues(web.id, { STRIPE_SECRET_KEY: "set" });

        github.file = file().replace("volume: 20GB", "volume: 10GB");
        const blocked = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(blocked.services.find(({ service }) => service === "db")).toMatchObject({
            action: "blocked",
            reason: "The database volume cannot shrink from 20 GB.",
        });
        expect(blocked.services.find(({ service }) => service === "worker")).toMatchObject({
            action: "orphaned",
            hasData: false,
        });
        await expect(fileStackService.apply(organizationId, blocked.id)).rejects.toThrow(
            "db: The database volume cannot shrink",
        );

        github.file = "version: 1\nservices:\n  web:\n    prot: 1\n";
        const invalid = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(invalid).toMatchObject({ status: "INVALID", issues: [{ path: "services.web", line: 4 }] });
        await expect(fileStackService.apply(organizationId, invalid.id)).rejects.toThrow("Fix fastploy.yaml before");

        github.file = file();
        const dropping = await fileStackService.planFromGitHub(organizationId, stack.id);
        await appService.save({ id: web.id, memoryLimit: 256 });
        await appVariablesService.setValues(web.id, { EXTRA: "1" });
        await expect(fileStackService.apply(organizationId, dropping.id)).rejects.toThrow(
            "The Environment changed since this plan.",
        );
        const fresh = await fileStackService.planFromGitHub(organizationId, stack.id);
        await fileStackService.apply(organizationId, fresh.id);
        const worker = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "worker" } });
        expect(await client.stackMember.findFirst({ where: { appId: worker.id } })).toBeNull();

        // Applying plans the file again, so the latest plan says nothing is left to change.
        const latest = await fileStackService.latestPlan(organizationId, stack.id);
        expect(latest?.id).not.toBe(fresh.id);
        expect(latest?.commitSha).toBe(fresh.commitSha);
        expect(latest?.services.map(({ action }) => action)).toEqual(["unchanged", "unchanged"]);
    });

    it("protects a service with a password from its secret or team login, locks it, and exports it back", async () => {
        const { organizationId, environment, stack } = await linked();
        const protectedFile = (protection: string) =>
            file().replace(
                "    secrets: [STRIPE_SECRET_KEY]",
                `    secrets: [STRIPE_SECRET_KEY, PREVIEW_PASSWORD]\n    protection: ${protection}`,
            );
        github.file = protectedFile("{ password: { username: preview, secret: PREVIEW_PASSWORD } }");
        const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(plan.services[0].changes).toContain("a password for preview");
        expect(plan.missingSecrets).toEqual([{ service: "web", names: ["STRIPE_SECRET_KEY", "PREVIEW_PASSWORD"] }]);
        await fileStackService.apply(organizationId, plan.id);
        const client = ctx.getDataAccess().client;
        const web = await client.app.findFirstOrThrow({
            where: { environmentId: environment.id, name: "web" },
            include: { appBasicAuths: true },
        });
        expect(web.protection).toBe("PASSWORD");
        expect(web.appBasicAuths).toEqual([
            expect.objectContaining({ username: "preview", passwordVariable: "PREVIEW_PASSWORD", password: "" }),
        ]);
        await expect(appService.saveBasicAuth({ appId: web.id, username: "eve", password: "x" })).rejects.toThrow(
            "This App's protection is managed by fastploy.yaml in Stack shop. Change protection in the file instead.",
        );
        await expect(appService.deleteBasicAuthById(web.appBasicAuths[0].id)).rejects.toThrow(
            "This App's protection is managed by fastploy.yaml",
        );
        await expect(appService.save({ id: web.id, protection: "NONE" })).rejects.toThrow(
            "This App's protection is managed by fastploy.yaml in Stack shop. Change protection in the file instead.",
        );
        expect((await fileStackService.planFromGitHub(organizationId, stack.id)).services[0].action).toBe("unchanged");

        github.file = protectedFile("team");
        const team = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(team.services[0].changes).toEqual(["protection: password → team"]);
        await fileStackService.apply(organizationId, team.id);
        expect((await client.app.findUniqueOrThrow({ where: { id: web.id } })).protection).toBe("TEAM");

        const exported = parseFastployFile((await fileExportService.export(organizationId, environment.id)).yaml);
        expect(exported.file?.services.web).toMatchObject({ protection: "team" });
    });

    it("exports an Environment as a file that reads back, with secret names but never their values", async () => {
        const { organizationId, environment, stack } = await linked();
        github.file = file();
        await fileStackService.apply(
            organizationId,
            (await fileStackService.planFromGitHub(organizationId, stack.id)).id,
        );
        const web = await ctx
            .getDataAccess()
            .client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        await appVariablesService.setValues(web.id, { STRIPE_SECRET_KEY: "sk_live_never_exported" });

        const { yaml, gaps } = await fileExportService.export(organizationId, environment.id);

        expect(gaps).toEqual([]);
        expect(yaml).not.toContain("sk_live_never_exported");
        const parsed = parseFastployFile(yaml);
        expect(parsed.issues).toEqual([]);
        expect(parsed.file?.services.web).toMatchObject({
            port: 3000,
            replicas: 2,
            // A plain setting stays a literal; only the credential becomes a secret name.
            env: { DATABASE_URL: ref("db.DATABASE_URL"), MODE: "production" },
            secrets: ["STRIPE_SECRET_KEY"],
        });
        // The export pins the PostgreSQL major the database runs.
        expect(parsed.file?.services.db).toMatchObject({ database: "postgres@18", volume: "20GB" });

        // Unlinking drops the Stack's aliases from the network document the Servers hold.
        const publish = vi.spyOn(netConfigService, "publishForEnvironment");
        await fileStackService.unlink(organizationId, stack.id);
        expect(publish).toHaveBeenCalledWith(environment.id);
        expect(await ctx.getDataAccess().client.stackMember.count({ where: { stackId: stack.id } })).toBe(0);
        expect(await ctx.getDataAccess().client.app.count({ where: { environmentId: environment.id } })).toBe(2);
        expect(await fileStackService.forEnvironment(organizationId, environment.id)).toBeNull();
    });

    it("shows the Stack to its page and the CLI, and deploys a push when deploying on push is on", async () => {
        const { organizationId, environment, stack } = await linked();
        github.file = file();
        github.commitSha = "b".repeat(40);
        const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
        await fileStackService.apply(organizationId, plan.id);
        const client = ctx.getDataAccess().client;
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        await appVariablesService.setValues(web.id, { STRIPE_SECRET_KEY: "set" });
        const domain = await client.domain.create({ data: { organizationId, name: "example.test" } });
        await client.appDomain.create({
            data: { appId: web.id, hostname: "shop.example.test", pathPrefix: "/api", port: 3000, domainId: domain.id },
        });

        await fileStackService.setDeployMode(organizationId, stack.id, true);
        github.commitSha = "c".repeat(40);
        const pushed = await fileStackService.onPush(organizationId, stack.id, github.commitSha);
        expect(pushed?.commitSha).toBe(github.commitSha);
        const deployment = await client.stackDeployment.findFirstOrThrow({ where: { stackId: stack.id } });
        expect(deployment.trigger).toBe("GITHUB");

        // The CLI's doctor names each service's open Alerts.
        const alert = (kind: "APP_MEMORY_HIGH" | "REPLICA_CRASH_LOOP", resolvedAt: Date | null = null) => ({
            organizationId,
            kind,
            subjectId: web.id,
            subjectName: "web",
            path: `/${web.projectId}/${web.environmentId}/${web.id}`,
            detail: `${kind} detail`,
            appId: web.id,
            resolvedAt,
        });
        await client.alert.createMany({
            data: [alert("APP_MEMORY_HIGH"), alert("REPLICA_CRASH_LOOP", new Date())],
        });
        const summary = await fileStackService.summary(organizationId, stack.id);
        expect(summary).toMatchObject({
            autoDeploy: true,
            repository: { owner: "acme", name: "shop", branch: "main", path: "fastploy.yaml" },
            latestDeployment: { id: deployment.id, commitSha: "c".repeat(40), status: "PENDING" },
        });
        expect(summary.services.find(({ name }) => name === "web")?.urls).toEqual(["https://shop.example.test/api"]);
        expect(summary.services.find(({ name }) => name === "web")?.alerts).toEqual([
            { kind: "APP_MEMORY_HIGH", detail: "APP_MEMORY_HIGH detail", openedAt: expect.any(Date) },
        ]);
        expect(summary.services.find(({ name }) => name === "db")?.alerts).toEqual([]);
        await expect(
            fileStackService.deploymentStatus(organizationId, "00000000-0000-4000-8000-000000000000"),
        ).rejects.toThrow("Deployment not found.");

        const withFile = await fileStackService.workspace(organizationId, stack.id, true);
        expect(withFile).toMatchObject({ environmentName: environment.name, fileText: github.file, autoDeploy: true });
        expect(withFile.members.map(({ serviceName }) => serviceName).sort()).toEqual(["db", "web"]);
        expect(withFile.deployments[0].apps.map(({ serviceName }) => serviceName).sort()).toEqual(["db", "web"]);
        expect((await fileStackService.workspace(organizationId, stack.id, false)).fileText).toBeUndefined();
    });

    it("moves a service's App domains to its new port when the file changes it", async () => {
        const { organizationId, environment, stack } = await linked();
        github.file = file();
        await fileStackService.apply(
            organizationId,
            (await fileStackService.planFromGitHub(organizationId, stack.id)).id,
        );
        const client = ctx.getDataAccess().client;
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        await client.appDomain.create({ data: { appId: web.id, hostname: "web.fastploy.test", port: 3000 } });

        // Without public: false, which would remove that generated domain.
        github.file = file().replace("    public: false\n", "").replace("port: 3000", "port: 8080");
        const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(plan.services.find(({ service }) => service === "web")?.changes).toEqual(
            expect.arrayContaining(["port 8080/tcp added", "port 3000/tcp removed"]),
        );
        await fileStackService.apply(organizationId, plan.id);
        expect(await client.appPort.findMany({ where: { appId: web.id }, select: { port: true } })).toEqual([
            { port: 8080 },
        ]);
        expect(await client.appDomain.findFirstOrThrow({ where: { appId: web.id } })).toMatchObject({ port: 8080 });
    });

    it("publishes TCP and UDP ports from the file, blocks one another App uses, and moves one between services", async () => {
        const { organizationId, environment, stack } = await linked();
        const client = ctx.getDataAccess().client;
        // An App the file does not declare holds 30882 on the Compute, over TCP.
        const other = await client.app.create({
            data: { name: "other", projectId: environment.projectId, environmentId: environment.id },
        });
        const held = await client.appPublicPort.create({
            data: { appId: other.id, computeId: environment.computeId, port: 9, publicPort: 30882, protocol: "TCP" },
        });
        const services = (mediaExpose: string, relayExpose = "[]") => `version: 1
services:
  media:
    image: nginx
    public: false
    ports: [30882, { port: 30882, protocol: udp }]
    expose: ${mediaExpose}
  relay:
    image: nginx
    public: false
    ports: [30882, { port: 30882, protocol: udp }]
    expose: ${relayExpose}
`;
        const planned = async (text: string) => {
            github.file = text;
            return fileStackService.planFromGitHub(organizationId, stack.id);
        };
        const both =
            "[{ port: 30882, public: 30882, keepClientAddress: true }, { port: 30882, public: 30882, protocol: udp, keepClientAddress: true }]";

        // A Compute gives the number to one App, so TCP of it blocks UDP too.
        const blocked = await planned(services("[{ port: 30882, public: 30882, protocol: udp }]"));
        expect(blocked.services.find(({ service }) => service === "media")).toMatchObject({
            action: "blocked",
            reason: "Public port 30882 is already in use by another App over TCP. A public port belongs to one App, which may publish it over TCP and UDP both.",
        });

        await client.appPublicPort.delete({ where: { id: held.id } });
        const first = await planned(services(both));
        expect(first.services.find(({ service }) => service === "media")?.changes).toEqual(
            expect.arrayContaining([
                "expose 30882/tcp → 30882, keeping client addresses, so it answers only on the Servers running a replica",
                "expose 30882/udp → 30882, keeping client addresses, so it answers only on the Servers running a replica",
            ]),
        );
        await fileStackService.apply(organizationId, first.id);
        const exposures = () =>
            client.appPublicPort.findMany({
                where: { computeId: environment.computeId },
                select: {
                    app: { select: { name: true } },
                    publicPort: true,
                    protocol: true,
                    keepClientAddress: true,
                },
                orderBy: [{ publicPort: "asc" }, { protocol: "asc" }],
            });
        expect(await exposures()).toEqual([
            { app: { name: "media" }, publicPort: 30882, protocol: "TCP", keepClientAddress: true },
            { app: { name: "media" }, publicPort: 30882, protocol: "UDP", keepClientAddress: true },
        ]);
        // The file owns them now: the dashboard asks before changing them.
        const media = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "media" } });
        const mediaExposure = await client.appPublicPort.findFirstOrThrow({ where: { appId: media.id } });
        await expect(appService.deletePublicPortById(mediaExposure.id)).rejects.toThrow(
            "TCP/UDP ports are managed by fastploy.yaml",
        );

        // The first apply's deployment ends, as the runner would end it.
        await client.appDeployment.updateMany({
            where: { app: { environmentId: environment.id } },
            data: { status: "APPLIED" },
        });
        await client.stackDeployment.updateMany({ where: { stackId: stack.id }, data: { status: "DEPLOYED" } });
        await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });

        // 30882 moves from media to relay in one apply.
        const moved = await planned(services("[]", "[{ port: 30882, public: 30882, protocol: udp }]"));
        expect(moved.services.map(({ action }) => action)).toEqual(["update", "update"]);
        await fileStackService.apply(organizationId, moved.id);
        expect(await exposures()).toEqual([
            { app: { name: "relay" }, publicPort: 30882, protocol: "UDP", keepClientAddress: false },
        ]);
    });

    it("backs a Production database up to Fastploy Backups unasked, continuously too, and refuses a storage the Organization lacks", async () => {
        vi.stubEnv("FP_BACKUPS_R2_ACCOUNT_ID", "account");
        vi.stubEnv("FP_BACKUPS_R2_BUCKET", "fastploy-backups");
        vi.stubEnv("FP_BACKUPS_R2_ACCESS_KEY_ID", "parent");
        vi.stubEnv("FP_BACKUPS_R2_SECRET_ACCESS_KEY", "secret");
        try {
            const { organizationId, stack } = await linked();
            const preview = await fileStackService.preview(organizationId, stack.id, file());
            expect(preview.services.find(({ service }) => service === "db")?.changes).toContain(
                "backups 0 3 * * * UTC, keep 7, to Fastploy Backups",
            );
            const unknown = await fileStackService.preview(
                organizationId,
                stack.id,
                file("    backup: { schedule: '0 3 * * *', keep: 7, storage: nowhere }\n"),
            );
            expect(unknown).toMatchObject({
                status: "INVALID",
                issues: [
                    {
                        message: "No Storage Connection is named nowhere. Choose one of: Fastploy Backups.",
                        path: "services.db.backup.storage",
                    },
                ],
            });
            const continuous = await fileStackService.preview(
                organizationId,
                stack.id,
                file("    backup: { schedule: '0 * * * *', keep: 7, storage: Fastploy Backups, continuous: true }\n"),
            );
            expect(continuous.issues).toEqual([]);
            expect(continuous.services.find(({ service }) => service === "db")?.changes).toContain(
                "backups 0 * * * * UTC, keep 7, continuous, to Fastploy Backups",
            );
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("deploys only an image CI built, keeps its tag on later applies and pushes, and takes the file's image once it changes", async () => {
        const { organizationId, environment, stack } = await linked();
        await connectGhcr(organizationId);
        const client = ctx.getDataAccess().client;
        const imageFile = (image: string) =>
            `version: 1\nservices:\n  web:\n    image: ${image}\n    port: 80\n    public: false\n  worker:\n    command: yarn worker\n`;
        const children = async (stackDeploymentId?: string) =>
            (
                await client.stackDeploymentApp.findMany({
                    where: { stackDeploymentId },
                    include: { stackMember: { select: { serviceName: true } } },
                })
            )
                .map(({ stackMember }) => stackMember.serviceName)
                .sort();
        // The runner is mocked: finish each deployment as it would.
        const finish = async () => {
            await client.appDeployment.updateMany({
                where: { app: { environmentId: environment.id } },
                data: { status: "APPLIED" },
            });
            await client.stackDeployment.updateMany({ where: { stackId: stack.id }, data: { status: "DEPLOYED" } });
            await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });
        };
        const planAndApply = async (images?: Record<string, string>) => {
            const plan = await fileStackService.planFromGitHub(organizationId, stack.id, undefined, { images });
            return { plan, applied: await fileStackService.apply(organizationId, plan.id) };
        };

        github.commitSha = "1".repeat(40);
        github.file = imageFile("ghcr.io/acme/web");
        const first = await planAndApply();
        expect(await children(first.applied.stackDeploymentId)).toEqual(["web", "worker"]);
        await finish();
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        expect(web.containerImageSource).toBe("ghcr.io/acme/web");

        // CI pushed ghcr.io/acme/web:abc123: only web deploys, the worker built from the repository keeps running.
        const retag = await planAndApply({ web: "ghcr.io/acme/web:abc123" });
        expect(retag.plan.services).toEqual([
            {
                service: "web",
                action: "update",
                changes: ["image: ghcr.io/acme/web → ghcr.io/acme/web:abc123"],
                tagOnly: true,
                image: { file: "ghcr.io/acme/web", deploys: "ghcr.io/acme/web:abc123" },
                pull: "pulled with Registry connection GHCR acme (best match)",
            },
            { service: "worker", action: "unchanged", changes: [] },
        ]);
        expect(await children(retag.applied.stackDeploymentId)).toEqual(["web"]);
        const [deployed] = await client.appDeployment.findMany({
            where: { appId: web.id },
            orderBy: { sequence: "desc" },
            take: 1,
        });
        expect(deployed.image).toBe("ghcr.io/acme/web:abc123");
        const status = await fileStackService.deploymentStatus(organizationId, retag.applied.stackDeploymentId ?? "");
        expect(status.services).toEqual([expect.objectContaining({ name: "web", image: "ghcr.io/acme/web:abc123" })]);
        await finish();

        // Applying the same file again, and a push of another commit, keep the tag; the push builds the worker.
        const again = await planAndApply();
        expect(again.plan.services[0]).toMatchObject({
            action: "unchanged",
            image: { file: "ghcr.io/acme/web", deploys: "ghcr.io/acme/web:abc123" },
        });
        expect(again.applied).toEqual({ waitingForSecrets: false, changed: [] });
        await fileStackService.setDeployMode(organizationId, stack.id, true);
        github.commitSha = "2".repeat(40);
        await fileStackService.onPush(organizationId, stack.id, github.commitSha);
        const pushed = await client.stackDeployment.findFirstOrThrow({
            where: { stackId: stack.id },
            orderBy: { createdAt: "desc" },
        });
        expect(await children(pushed.id)).toEqual(["worker"]);
        expect((await client.app.findUniqueOrThrow({ where: { id: web.id } })).containerImageSource).toBe(
            "ghcr.io/acme/web:abc123",
        );
        await finish();

        // Changing the file's image replaces the tag CI deployed.
        github.file = imageFile("ghcr.io/acme/web:2.0");
        const changed = await planAndApply();
        expect(changed.plan.services[0]).toMatchObject({
            action: "update",
            changes: ["image: ghcr.io/acme/web:abc123 → ghcr.io/acme/web:2.0"],
        });
        expect((await client.app.findUniqueOrThrow({ where: { id: web.id } })).containerImageSource).toBe(
            "ghcr.io/acme/web:2.0",
        );
        await finish();

        await expect(
            fileStackService.planFromGitHub(organizationId, stack.id, undefined, {
                images: { web: "ghcr.io/evil/web:1" },
            }),
        ).rejects.toThrow("ghcr.io/evil/web:1 is another repository than ghcr.io/acme/web.");
        await expect(
            fileStackService.planFromGitHub(organizationId, stack.id, undefined, { images: { worker: "v1" } }),
        ).rejects.toThrow("worker has no image in fastploy.yaml.");
    });

    it("lets a tag of the file's image change outside the file, and nothing else it manages", async () => {
        const { organizationId, environment, stack } = await linked();
        await connectGhcr(organizationId);
        const pinned = `ghcr.io/acme/web@${fakeImageDigest(webImage)}`;
        github.file = "version: 1\nservices:\n  web:\n    image: ghcr.io/acme/web:1.0\n    replicas: 2\n";
        await fileStackService.apply(
            organizationId,
            (await fileStackService.planFromGitHub(organizationId, stack.id)).id,
        );
        const client = ctx.getDataAccess().client;
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });

        await appService.save({ id: web.id, containerImageSource: pinned });
        await expect(appService.save({ id: web.id, containerImageSource: "ghcr.io/evil/web:1" })).rejects.toThrow(
            "The image is managed by fastploy.yaml in Stack shop. Change image in the file instead.",
        );
        await expect(appService.save({ id: web.id, replicas: 3 })).rejects.toThrow(
            "Replicas are managed by fastploy.yaml in Stack shop. Change replicas in the file instead.",
        );
        const kept = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(kept.services[0]).toMatchObject({
            action: "unchanged",
            image: { file: "ghcr.io/acme/web:1.0", deploys: pinned },
        });
    });

    it("previews a file without storing it, posts a pull request's plan, and deploys nothing when nothing needs it", async () => {
        const { organizationId, stack } = await linked();
        const drafts = () => ctx.getDataAccess().client.stackDraft.count({ where: { stackId: stack.id } });

        const preview = await fileStackService.preview(
            organizationId,
            stack.id,
            "version: 1\nservices:\n  web: { image: nginx, domains: [a.example.test] }\n",
        );
        expect(preview).toMatchObject({
            status: "INVALID",
            issues: [{ message: "web has domains but no TCP port to send them to." }],
        });
        expect(await drafts()).toBe(0);

        github.file = "version: 1\nservices:\n  cache:\n    database: redis\n";
        github.checks = [];
        await fileStackService.onPullRequest(organizationId, stack.id, "d".repeat(40));
        expect(github.checks).toEqual([
            expect.objectContaining({
                headSha: "d".repeat(40),
                conclusion: "success",
                title: expect.stringContaining("Changes 1 service"),
            }),
        ]);
        github.missing = true;
        await fileStackService.onPullRequest(organizationId, stack.id, "e".repeat(40));
        github.missing = false;
        expect(github.checks[1]).toMatchObject({
            conclusion: "failure",
            summary: "- File: fastploy.yaml is missing in this commit.",
        });
        // Without the Checks permission there is no check: one line says which permission, and nothing fails.
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.mocked(githubAppService.createCheckRun).mockRejectedValueOnce(new GitHubRequestError(403));
        await fileStackService.onPullRequest(organizationId, stack.id, "f".repeat(40));
        expect(warn).toHaveBeenCalledExactlyOnceWith(
            "[FileStack] No plan check on acme/shop: the Fastploy GitHub App lacks the Checks write permission.",
        );
        warn.mockRestore();
        expect(await drafts()).toBe(0);

        const first = await fileStackService.planFromGitHub(organizationId, stack.id);
        const created = await fileStackService.apply(organizationId, first.id);
        const again = await fileStackService.planFromGitHub(organizationId, stack.id);
        await expect(fileStackService.apply(organizationId, again.id)).rejects.toThrow(
            "A deployment is already running. Wait for it to finish.",
        );
        const client = ctx.getDataAccess().client;
        const children = await client.stackDeploymentApp.findMany({
            where: { stackDeploymentId: created.stackDeploymentId },
        });
        await client.$transaction([
            client.stackDeployment.update({ where: { id: created.stackDeploymentId }, data: { status: "DEPLOYED" } }),
            client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } }),
            client.appDeployment.updateMany({
                where: { id: { in: children.map(({ deploymentId }) => deploymentId) } },
                data: { status: "APPLIED" },
            }),
        ]);
        await expect(fileStackService.apply(organizationId, again.id)).resolves.toEqual({
            waitingForSecrets: false,
            changed: [],
        });
        // A rollout that failed after it applied is not running: the next deploy retries it, file unchanged.
        const [cache] = children;
        await client.appDeployment.update({ where: { id: cache.deploymentId }, data: { status: "DEPLOYING" } });
        const reason = "A Replica stopped with exit code 1 and keeps restarting. Check the App's logs.";
        expect(await appDeploymentService.finishRollout(cache.appId, cache.deploymentId, reason)).toBe(true);
        expect(await client.appDeployment.findUniqueOrThrow({ where: { id: cache.deploymentId } })).toMatchObject({
            status: "ERROR",
            errorMessage: reason,
        });
        expect(await client.alert.findFirst({ where: { appId: cache.appId, resolvedAt: null } })).toMatchObject({
            kind: "DEPLOYMENT_FAILED",
            detail: reason,
        });
        const retry = await fileStackService.apply(
            organizationId,
            (await fileStackService.planFromGitHub(organizationId, stack.id)).id,
        );
        expect(retry.stackDeploymentId).toBeDefined();
        const retried = await client.stackDeploymentApp.findMany({
            where: { stackDeploymentId: retry.stackDeploymentId },
        });
        expect(retried.map(({ appId }) => appId)).toEqual([cache.appId]);
        await expect(fileStackService.getPlan(organizationId, "00000000-0000-4000-8000-000000000000")).rejects.toThrow(
            "Plan not found.",
        );
        await expect(fileStackService.getStack(organizationId, "00000000-0000-4000-8000-000000000000")).rejects.toThrow(
            "does not follow a fastploy.yaml",
        );
    });
    it("deploys a service whose variables were saved outside the file, as `fastploy env set` leaves them", async () => {
        const { organizationId, stack } = await linked();
        const client = ctx.getDataAccess().client;
        github.file = "version: 1\nservices:\n  web: { image: nginx }\n";
        const created = await fileStackService.apply(
            organizationId,
            (await fileStackService.planFromGitHub(organizationId, stack.id)).id,
        );
        const [web] = await client.stackDeploymentApp.findMany({
            where: { stackDeploymentId: created.stackDeploymentId },
        });
        await client.$transaction([
            client.stackDeployment.update({ where: { id: created.stackDeploymentId }, data: { status: "DEPLOYED" } }),
            client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } }),
            client.appDeployment.update({ where: { id: web.deploymentId }, data: { status: "APPLIED" } }),
        ]);
        const plan = async () => (await fileStackService.planFromGitHub(organizationId, stack.id)).id;
        expect((await fileStackService.apply(organizationId, await plan())).stackDeploymentId).toBeUndefined();

        await appVariablesService.setValues(web.appId, { FEATURE_FLAG: "on" });
        const saved = await fileStackService.apply(organizationId, await plan());
        expect(saved.stackDeploymentId).toBeDefined();
        const deployed = await client.stackDeploymentApp.findMany({
            where: { stackDeploymentId: saved.stackDeploymentId },
        });
        expect(deployed.map(({ appId }) => appId)).toEqual([web.appId]);
        // Not a forced build: an image built from the same commit and build inputs is reused.
        const [reserved] = await client.appDeployment.findMany({ where: { id: deployed[0].deploymentId } });
        expect(reserved.forceBuild).toBe(false);
    });

    it("pulls images with the Registry connection the file names, blocks one no Server could pull, and deploys a tag that moved", async () => {
        const { organizationId, environment, stack } = await linked();
        const client = ctx.getDataAccess().client;
        const acme = await client.containerRegistryConnection.create({
            data: {
                organizationId,
                name: "GHCR acme",
                provider: "GHCR",
                registryHost: "ghcr.io/acme",
                username: "octo",
                encryptedPassword: CryptoUtils.encrypt("ghp_good"),
            },
        });
        const web = (extra = "") =>
            `version: 1\nservices:\n  web:\n    image: ghcr.io/acme/web:latest\n    registry: GHCR acme\n    port: 3000\n    public: false\n${extra}`;
        const plan = () => fileStackService.planFromGitHub(organizationId, stack.id);

        github.file = web("  api:\n    image: ghcr.io/other/api:1\n  edge:\n    image: 10.0.0.5:5000/edge:1\n");
        const blocked = await plan();
        expect(blocked.services).toEqual([
            {
                service: "web",
                action: "create",
                changes: ["image ghcr.io/acme/web:latest"],
                image: { file: "ghcr.io/acme/web:latest", deploys: "ghcr.io/acme/web:latest" },
                pull: "pulled with Registry connection GHCR acme",
            },
            {
                service: "api",
                action: "blocked",
                changes: [],
                reason: "Fastploy can't pull ghcr.io/other/api:1. It is private or doesn't exist: check the name, or add a Registry connection for ghcr.io with a classic token that has read:packages.",
            },
            {
                service: "edge",
                action: "blocked",
                changes: [],
                reason: "Fastploy couldn't reach 10.0.0.5:5000 to check 10.0.0.5:5000/edge:1, and no Server of the Compute that runs Apps is connected to check it instead. Deploy again once one is.",
            },
        ]);
        await expect(fileStackService.apply(organizationId, blocked.id)).rejects.toThrow("api: Fastploy can't pull");

        github.file = web().replace("GHCR acme", "Quay");
        expect(await plan()).toMatchObject({
            status: "INVALID",
            issues: [
                {
                    message: "web names Registry connection Quay, which does not exist. Choose one of: GHCR acme.",
                    path: "services.web",
                },
            ],
        });

        github.file = web();
        const created = await fileStackService.apply(organizationId, (await plan()).id);
        const app = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        expect(app).toMatchObject({ sourceType: "CONTAINER", containerRegistryConnectionId: acme.id });
        await expect(appService.save({ id: app.id, containerRegistryConnectionId: null })).rejects.toThrow(
            "The registry is managed by fastploy.yaml in Stack shop. Change registry in the file instead.",
        );
        const child = await client.stackDeploymentApp.findFirstOrThrow({
            where: { stackDeploymentId: created.stackDeploymentId, appId: app.id },
        });
        // What the Stack runner leaves behind once web runs at the digest its tag named.
        const first = fakeImageDigest(webImage);
        await client.$transaction([
            client.stackDeployment.update({ where: { id: created.stackDeploymentId }, data: { status: "DEPLOYED" } }),
            client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } }),
            client.appDeployment.update({
                where: { id: child.deploymentId },
                data: { status: "APPLIED", imageDigest: first },
            }),
        ]);
        const latest = { file: "ghcr.io/acme/web:latest", deploys: "ghcr.io/acme/web:latest" };
        const pull = "pulled with Registry connection GHCR acme";
        expect((await plan()).services).toEqual([
            { service: "web", action: "unchanged", changes: [], image: latest, pull },
        ]);

        const moved = { ...webImage, revision: 2 };
        setFakeRegistry(registries(moved));
        const retagged = await plan();
        const short = (digest: string) => digest.slice("sha256:".length, "sha256:".length + 12);
        expect(retagged.services).toEqual([
            {
                service: "web",
                action: "update",
                changes: [
                    `image ghcr.io/acme/web:latest has a new digest: ${short(first)} → ${short(fakeImageDigest(moved))}`,
                ],
                image: latest,
                pull,
            },
        ]);
        const redeployed = await fileStackService.apply(organizationId, retagged.id);
        expect(
            await client.stackDeploymentApp.count({
                where: { stackDeploymentId: redeployed.stackDeploymentId, appId: app.id },
            }),
        ).toBe(1);
    });

    it("builds only the services whose folders a commit changed, and reads a commit that builds nothing as live", async () => {
        const { organizationId, environment, stack } = await linked();
        const client = ctx.getDataAccess().client;
        const { default: runner } = await vi.importActual<{ default: typeof stackDeploymentRunnerModule }>(
            "@/worker/jobs/stack-deployment-runner.service",
        );
        const commits = ["4", "5", "6", "7"].map((digit) => digit.repeat(40));
        const monorepo = (apiReplicas = 1, webTraffic = "") =>
            `version: 1\nservices:\n  web:\n    build: { root: apps/web }\n${webTraffic}  api:\n    build: { method: dockerfile, root: apps/api }\n    replicas: ${apiReplicas}\n`;
        const deployed = async (stackDeploymentId?: string) =>
            (
                await client.stackDeploymentApp.findMany({
                    where: { stackDeploymentId },
                    include: { stackMember: { select: { serviceName: true } } },
                })
            )
                .map(({ stackMember }) => stackMember.serviceName)
                .sort();
        // The runner is mocked: finish each deployment as it would.
        const finish = async () => {
            await client.appDeployment.updateMany({
                where: { app: { environmentId: environment.id } },
                data: { status: "APPLIED" },
            });
            await client.stackDeployment.updateMany({ where: { stackId: stack.id }, data: { status: "DEPLOYED" } });
            await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });
        };
        const planAndApply = async (commitSha: string) => {
            github.commitSha = commitSha;
            const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
            return { plan, applied: await fileStackService.apply(organizationId, plan.id) };
        };
        try {
            github.file = monorepo();
            const first = await planAndApply(commits[0]);
            expect(await deployed(first.applied.stackDeploymentId)).toEqual(["api", "web"]);
            await finish();

            // The commit changed apps/api and the README: api builds it, web keeps running the first commit.
            github.unchanged = ["apps/web"];
            github.compared = [];
            const apiOnly = await planAndApply(commits[1]);
            expect(apiOnly.plan.services).toEqual([
                {
                    service: "web",
                    action: "unchanged",
                    changes: [],
                    runs: { commit: commits[0], folders: ["apps/web"] },
                },
                { service: "api", action: "unchanged", changes: [] },
            ]);
            expect(github.compared).toEqual(
                expect.arrayContaining([
                    { commits: [commits[0], commits[1]], folders: ["apps/web"] },
                    { commits: [commits[0], commits[1]], folders: ["apps/api"] },
                ]),
            );
            expect(await deployed(apiOnly.applied.stackDeploymentId)).toEqual(["api"]);
            await finish();
            const [second] = await fileStackService.deployments(organizationId, stack.id, { commit: commits[1] });
            expect(second).toMatchObject({ status: "DEPLOYED", commitSha: commits[1] });

            // Only the README changed: nothing builds, and the commit still gets a deployment, without services.
            github.unchanged = ["apps/web", "apps/api"];
            const readme = await planAndApply(commits[2]);
            expect(readme.plan.services.map(({ service, runs }) => [service, runs?.commit])).toEqual([
                ["web", commits[0]],
                ["api", commits[1]],
            ]);
            expect(readme.applied.stackDeploymentId).toBeDefined();
            expect(await deployed(readme.applied.stackDeploymentId)).toEqual([]);
            await runner.run(readme.applied.stackDeploymentId as string);
            expect(
                await fileStackService.deployments(organizationId, stack.id, { commit: commits[2].slice(0, 7) }),
            ).toEqual([expect.objectContaining({ status: "DEPLOYED", commitSha: commits[2], services: [] })]);
            expect(await client.stack.findUniqueOrThrow({ where: { id: stack.id } })).toMatchObject({
                lifecycleStatus: "RUNNING",
            });
            // Deploying the same commit again records nothing more.
            expect((await planAndApply(commits[2])).applied).toEqual({ waitingForSecrets: false, changed: [] });
            expect(await fileStackService.deployments(organizationId, stack.id, { commit: commits[2] })).toHaveLength(
                1,
            );

            // A push follows the same rule; a changed setting still deploys its service.
            await fileStackService.setDeployMode(organizationId, stack.id, true);
            github.file = monorepo(2);
            github.commitSha = commits[3];
            await fileStackService.onPush(organizationId, stack.id, commits[3]);
            const [pushed] = await fileStackService.deployments(organizationId, stack.id, { commit: commits[3] });
            expect(pushed.services.map(({ name }) => name)).toEqual(["api"]);
            await finish();

            // A change that applies live, such as traffic protection, neither builds nor restarts web.
            github.file = monorepo(2, "    traffic: { allow: [203.0.113.7], securityHeaders: true }\n");
            const traffic = await planAndApply("9".repeat(40));
            expect(traffic.plan.services.find(({ service }) => service === "web")).toMatchObject({
                action: "update",
                live: true,
                runs: { commit: commits[0], folders: ["apps/web"] },
            });
            expect(await deployed(traffic.applied.stackDeploymentId)).toEqual([]);
            expect(
                await client.app.findFirstOrThrow({
                    where: { environmentId: environment.id, name: "web" },
                    select: { allowedAddresses: true, securityHeaders: true },
                }),
            ).toEqual({ allowedAddresses: ["203.0.113.7"], securityHeaders: true });
            await finish();

            // An App changed since it deployed, here in the dashboard, builds again whatever the commit changed.
            const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
            await appService.save({ id: web.id, memoryLimit: 512 });
            const edited = await planAndApply("8".repeat(40));
            expect(edited.plan.services.find(({ service }) => service === "web")?.runs).toBeUndefined();
            expect(await deployed(edited.applied.stackDeploymentId)).toEqual(["web"]);
        } finally {
            github.unchanged = [];
        }
    });

    /** A Stack whose web App has its secret, deploying on push. */
    async function deployingOnPush() {
        const linkedStack = await linked();
        const { organizationId, stack } = linkedStack;
        github.file = file();
        github.commitSha = "b".repeat(40);
        const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
        await fileStackService.apply(organizationId, plan.id);
        const client = ctx.getDataAccess().client;
        const web = await client.app.findFirstOrThrow({
            where: { environmentId: linkedStack.environment.id, name: "web" },
        });
        await appVariablesService.setValues(web.id, { STRIPE_SECRET_KEY: "set" });
        await fileStackService.setDeployMode(organizationId, stack.id, true);
        return linkedStack;
    }

    const pushes = (stackId: string) =>
        ctx
            .getDataAccess()
            .client.stackDeployment.findMany({
                where: { stackId },
                orderBy: { createdAt: "asc" },
                select: { trigger: true, release: { select: { sourceCommitSha: true } } },
            })
            .then((rows) => rows.map(({ trigger, release }) => `${trigger} ${release.sourceCommitSha?.[0]}`));

    it("deploys a push whose commit was planned before, once however often GitHub tells of it, and an earlier commit the branch goes back to", async () => {
        const { organizationId, environment, stack } = await deployingOnPush();
        const push = async (letter: string) => {
            github.commitSha = letter.repeat(40);
            return fileStackService.onPush(organizationId, stack.id, github.commitSha);
        };
        github.commitSha = "c".repeat(40);
        await fileStackService.planFromGitHub(organizationId, stack.id);
        expect((await push("c"))?.commitSha).toBe("c".repeat(40));
        expect(await pushes(stack.id)).toEqual(["GITHUB c"]);
        expect(await push("c")).toBeUndefined();

        await push("d");
        expect(await push("d")).toBeUndefined();
        await finishDeployment(stack.id, environment.id);
        await fileStackService.deployQueued(stack.id);
        await finishDeployment(stack.id, environment.id);
        expect(await push("d")).toBeUndefined();
        expect(await pushes(stack.id)).toEqual(["GITHUB c", "GITHUB d"]);

        await push("c");
        expect(await pushes(stack.id)).toEqual(["GITHUB c", "GITHUB d", "GITHUB c"]);
    });

    it("plans a push again when the Environment changed since its plan, and keeps one that must wait after all", async () => {
        const { organizationId, environment, stack } = await deployingOnPush();
        const client = ctx.getDataAccess().client;
        const queued = async () => (await client.stack.findUniqueOrThrow({ where: { id: stack.id } })).queuedCommitSha;
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        const pushed = "c".repeat(40);
        github.commitSha = pushed;
        const stale = await fileStackService.planFromGitHub(organizationId, stack.id);
        await appVariablesService.setValues(web.id, { EXTRA: "1" });
        await expect(fileStackService.apply(organizationId, stale.id)).rejects.toBeInstanceOf(ConflictException);
        expect(await pushes(stack.id)).toEqual([]);

        const apply = vi.spyOn(fileStackService, "apply");
        try {
            const changed = new ConflictException("The Environment changed since this plan.");
            apply.mockRejectedValueOnce(changed).mockRejectedValueOnce(changed);
            await fileStackService.applyOrQueue(organizationId, stale.id, stack, pushed);
            expect(apply).toHaveBeenCalledTimes(2);
            expect(await queued()).toBe(pushed);
        } finally {
            apply.mockRestore();
        }
        await fileStackService.deployQueuedPushes();
        expect(await queued()).toBeNull();
        expect(await pushes(stack.id)).toEqual(["GITHUB c"]);
        await finishDeployment(stack.id, environment.id);

        // Its own stale plan is made again at once.
        const next = "d".repeat(40);
        github.commitSha = next;
        const older = await fileStackService.planFromGitHub(organizationId, stack.id);
        await appVariablesService.setValues(web.id, { EXTRA: "2" });
        await fileStackService.applyOrQueue(organizationId, older.id, stack, next);
        expect(await pushes(stack.id)).toEqual(["GITHUB c", "GITHUB d"]);
        expect(await queued()).toBeNull();
    });

    it("queues a push that arrives while a deployment runs, the newest in place of an older one, and deploys it after", async () => {
        const { organizationId, stack } = await deployingOnPush();
        const client = ctx.getDataAccess().client;
        const push = (letter: string) => {
            github.commitSha = letter.repeat(40);
            return fileStackService.onPush(organizationId, stack.id, github.commitSha);
        };
        const deployments = () =>
            client.stackDeployment.findMany({
                where: { stackId: stack.id },
                orderBy: { createdAt: "asc" },
                include: { release: { select: { sourceCommitSha: true } } },
            });

        await push("c");
        expect(await deployments()).toHaveLength(1);
        await push("d");
        await push("e");
        expect(await deployments()).toHaveLength(1);
        expect((await fileStackService.summary(organizationId, stack.id)).queuedCommitSha).toBe("e".repeat(40));
        // A deployment runs, so another apply would have to wait for it.
        const late = await fileStackService.planFromGitHub(organizationId, stack.id);
        await expect(fileStackService.apply(organizationId, late.id)).rejects.toBeInstanceOf(ConflictException);

        // Nothing deploys while the first still runs; once it ends, the newest push does.
        await fileStackService.deployQueued(stack.id);
        expect(await deployments()).toHaveLength(1);
        await client.stackDeployment.updateMany({ where: { stackId: stack.id }, data: { status: "DEPLOYED" } });
        await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });
        await fileStackService.deployQueuedPushes();
        const after = await deployments();
        expect(after.map(({ release }) => release.sourceCommitSha)).toEqual(["c".repeat(40), "e".repeat(40)]);
        expect(after[1].trigger).toBe("GITHUB");
        expect((await client.stack.findUniqueOrThrow({ where: { id: stack.id } })).queuedCommitSha).toBeNull();
        await fileStackService.deployQueued(stack.id);
        expect(await deployments()).toHaveLength(2);
    });

    it("returns the deployment an apply with the same idempotency key started, and finds it by the key", async () => {
        const { organizationId, stack } = await deployingOnPush();
        github.commitSha = "c".repeat(40);
        const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
        const first = await fileStackService.apply(organizationId, plan.id, { idempotencyKey: "ci-7" });
        expect(first.stackDeploymentId).toBeDefined();
        // The answer was lost: the same apply again, and even a new plan with the key, return that deployment.
        expect(await fileStackService.apply(organizationId, plan.id, { idempotencyKey: "ci-7" })).toEqual({
            stackDeploymentId: first.stackDeploymentId,
            waitingForSecrets: false,
            changed: [],
        });
        const again = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(
            (await fileStackService.apply(organizationId, again.id, { idempotencyKey: "ci-7" })).stackDeploymentId,
        ).toBe(first.stackDeploymentId);
        const found = await fileStackService.deployments(organizationId, stack.id, { idempotencyKey: "ci-7" });
        expect(found.map(({ id }) => id)).toEqual([first.stackDeploymentId]);
        expect(await fileStackService.deployments(organizationId, stack.id, { idempotencyKey: "ci-8" })).toEqual([]);
    });

    it("plans an earlier deployment again with its commit and the digest each image ran", async () => {
        const { organizationId, environment, stack } = await linked();
        await connectGhcr(organizationId);
        const client = ctx.getDataAccess().client;
        github.file = "version: 1\nservices:\n  web:\n    image: ghcr.io/acme/web\n    port: 80\n    public: false\n";
        github.commitSha = "1".repeat(40);
        const first = await fileStackService.planFromGitHub(organizationId, stack.id, undefined, { tag: "1.0" });
        const released = await fileStackService.apply(organizationId, first.id);
        const digest = fakeImageDigest({ revision: 3 });
        await client.appDeployment.updateMany({
            where: { app: { environmentId: environment.id } },
            // As a service built from the repository records its build.
            data: { status: "APPLIED", imageDigest: digest, buildJobName: "build-web-first", buildDigest: digest },
        });
        const id = released.stackDeploymentId ?? "";
        await expect(fileStackService.releaseOf(organizationId, id, stack.id)).rejects.toThrow(
            "Only a deployment of a commit that finished can be deployed again.",
        );
        await client.stackDeployment.update({ where: { id }, data: { status: "DEPLOYED", finishedAt: new Date() } });
        await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });

        // A later deployment runs 2.0 from another commit; the earlier one comes back at its exact digest.
        github.commitSha = "2".repeat(40);
        const later = await fileStackService.planFromGitHub(organizationId, stack.id, undefined, { tag: "2.0" });
        await fileStackService.apply(organizationId, later.id);
        await client.stackDeployment.updateMany({ where: { stackId: stack.id }, data: { status: "DEPLOYED" } });
        await client.stack.update({ where: { id: stack.id }, data: { lifecycleStatus: "RUNNING" } });
        const release = await fileStackService.releaseOf(organizationId, id, stack.id);
        expect(release).toEqual({
            commitSha: "1".repeat(40),
            images: { web: `ghcr.io/acme/web:1.0@${digest}` },
        });
        github.commitSha = release.commitSha;
        const back = await fileStackService.planFromGitHub(organizationId, stack.id, release.commitSha, {
            release: release.images,
        });
        expect(back.services[0]).toMatchObject({
            action: "update",
            image: { deploys: `ghcr.io/acme/web:1.0@${digest}` },
        });
        // Rolling back marks what it deploys, so its notifications say it rolled back, and runs the image it built.
        const rolled = await fileStackService.apply(organizationId, back.id, { trigger: "ROLLBACK" });
        const [child] = await client.stackDeploymentApp.findMany({
            where: { stackDeploymentId: rolled.stackDeploymentId },
            select: { deploymentId: true },
        });
        expect(await client.appDeployment.findUniqueOrThrow({ where: { id: child.deploymentId } })).toMatchObject({
            trigger: "rollback",
            gitCommitHash: "1".repeat(40),
            buildJobName: "build-web-first",
            buildDigest: digest,
        });

        const other = await linked();
        await expect(fileStackService.releaseOf(other.organizationId, id, other.stack.id)).rejects.toThrow(
            "Deployment not found.",
        );
    });

    it("warns in the plan about a new hostname whose DNS does not reach the Compute yet", async () => {
        const { organizationId, stack } = await linked();
        const client = ctx.getDataAccess().client;
        dns.compute = ["203.0.113.10"];
        dns.answers = { "shop.example.test": ["198.51.100.7"], "api.example.test": ["203.0.113.10"] };
        try {
            github.commitSha = "c".repeat(40);
            github.file = `version: 1
services:
  web:
    port: 3000
    domains: [shop.example.test, api.example.test]
`;
            const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
            expect(plan.services[0].warning).toBe(
                "DNS does not send shop.example.test to this Compute yet; it goes live once you add its record, which fastploy status names after deploying.",
            );
            // Fastploy writes the records of a domain it reaches in Cloudflare itself.
            await client.domain.create({
                data: { organizationId, name: "example.test", status: "VERIFIED", cloudflareZoneId: "zone" },
            });
            expect(
                (await fileStackService.planFromGitHub(organizationId, stack.id)).services[0].warning,
            ).toBeUndefined();
        } finally {
            dns.compute = [];
            dns.answers = {};
        }
    });
});

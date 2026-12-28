vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
// The spec drives the worker's passes itself, one at a time.
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));
vi.mock("@/server/signals/image-copy.signal", () => ({ imageCopySignal: { publish: vi.fn() } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: {
        setOwnerAppId: vi.fn(),
        catchErrosAndLog: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    },
    dlog: vi.fn(),
}));

import type { Server } from "node:http";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { type FakeImage, fakeImageDigest, setFakeRegistry, startFakeRegistry } from "@/__tests__/fake-registry.utils";
import { memoryRegistry } from "@/__tests__/memory-registry.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import appTemplateService from "@/server/apps/app-template.service";
import { withVersion } from "@/server/apps/app-template.utils";
import postgresExtensionService from "@/server/apps/postgres-extension.service";
import stagedChangesService from "@/server/apps/staged-changes.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import agentWorkService from "@/server/compute/agent-work.service";
import deploymentService from "@/server/deployments/deployment.service";
import { dlog } from "@/server/deployments/deployment-logs.service";
import projectDeploymentService from "@/server/deployments/project-deployment.service";
import rolloutService from "@/server/runtime/rollout.service";
import { imageCopySignal } from "@/server/signals/image-copy.signal";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { type AgentContainerStatus, workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";
import { postgresVersion } from "@/shared/postgres/postgres-catalog";
import { postgreAppTemplate } from "@/shared/templates/databases/postgres.template";
import deploymentImageCopyService from "@/worker/jobs/deployment-image-copy.service";
import plannedExtensionsService from "@/worker/jobs/planned-extensions.service";

const base: FakeImage = { ports: ["5432/tcp"], revision: 19 };
/** Each extension's image, as ghcr.io serves it. */
const extensions: Record<string, FakeImage> = {
    vector: { layers: ["vector"] },
    postgis: { layers: ["postgis"] },
    pg_cron: { layers: ["pg_cron"] },
};
const extensionImage = (name: string) => `ghcr.io/fastploy/postgres:19-${name}@${fakeImageDigest(extensions[name])}`;
/** Its copy in the Compute's registry, which a Server pulls. */
const copyOf = (image: string) => image.replace("ghcr.io/", "registry.fastploy.internal/");
const images = () =>
    [
        `19=ghcr.io/fastploy/postgres@${fakeImageDigest(base)}`,
        ...Object.keys(extensions).map((name) => `19/${name}=${extensionImage(name)}`),
    ].join(",");

type Replica = ReturnType<typeof workloadsDesiredZodModel.parse>["replicas"][number];

/**
 * PostgreSQL databases against PostgreSQL and the FakeAgent: a database on the major it
 * chose, deployed through the real deploy path, then extensions enabled in it as the dashboard enables them. The fake
 * Agent answers the database's SQL as PostgreSQL would.
 */
describe("PostgreSQL databases on the runtime", () => {
    const ctx = createPrismaTestContext("postgres-databases");
    const db = () => ctx.getDataAccess().client;
    let registryServer: Server;
    let registry: ReturnType<typeof memoryRegistry>;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;
    /** What the database has: the extensions it offers and those created, as the fake PostgreSQL keeps them. */
    let offered: Set<string>;
    let created: Set<string>;
    let preloaded: string[];
    const statements: string[] = [];

    beforeAll(async () => {
        registryServer = await startFakeRegistry({ hosts: {} });
    });
    afterAll(async () => {
        registryServer.close();
        await closeListenConnection();
    });
    beforeEach(() => {
        vi.clearAllMocks();
        setFakeRegistry({
            hosts: {
                "ghcr.io": {
                    repositories: {
                        "fastploy/postgres": {
                            private: false,
                            tags: {
                                "19.0": base,
                                ...Object.fromEntries(
                                    Object.entries(extensions).map(([name, image]) => [`19-${name}`, image]),
                                ),
                            },
                        },
                    },
                },
            },
        });
        vi.stubEnv("BETTER_AUTH_SECRET", "postgres-databases-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "postgres-databases-integration-gateway-key-1");
        vi.stubEnv("FP_POSTGRES_IMAGES", images());
        offered = new Set(["pg_trgm", "plpgsql"]);
        created = new Set(["plpgsql"]);
        preloaded = ["pg_stat_statements"];
        statements.length = 0;
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** The fake PostgreSQL behind the Agent's exec stream. */
    function answer(sql: string) {
        statements.push(sql);
        if (sql.includes("FROM pg_available_extensions e"))
            return JSON.stringify(
                [...offered].map((name) => ({
                    name,
                    defaultVersion: "1.0",
                    installedVersion: created.has(name) ? "1.0" : null,
                    schema: created.has(name) ? "public" : null,
                    comment: "",
                })),
            );
        const waiting = /WHERE name = '([^']+)'\) \|\| ' ' \|\| current_setting/.exec(sql);
        if (waiting) return `${offered.has(waiting[1]) ? 1 : 0} ${preloaded.join(",")}`;
        const create = /CREATE EXTENSION IF NOT EXISTS "([^"]+)"/.exec(sql);
        if (create) created.add(create[1]);
        const drop = /DROP EXTENSION IF EXISTS "([^"]+)"/.exec(sql);
        if (drop) created.delete(drop[1]);
        if (sql.startsWith("SELECT datname")) return "postgresdb";
        if (sql === "SELECT extname FROM pg_extension") return [...created].join("\n");
        return "";
    }

    async function seed() {
        fake = await startFakeAgent({ servers: 1, capabilities: ["workloads", "volume.images"] });
        await db().computeNode.updateMany({
            where: { computeId: fake.computeId },
            data: {
                cpuMillis: 4000,
                memoryBytes: BigInt(8 * 1024 ** 3),
                storageReport: { filesystem: { sizeBytes: 100 * 1024 ** 3 }, volumes: [], orphans: [] },
            },
        });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Databases",
            compute.organizationId,
            compute.id,
        );
        const [appId] = await appTemplateService.createAppFromTemplate(
            project.id,
            environment.id,
            withVersion(structuredClone(postgreAppTemplate), "19"),
        );
        const [server] = fake.servers;
        // The Server runs the Compute's registry, which the release's images are copied into.
        await db().computeCredential.create({
            data: {
                computeId: compute.id,
                consumer: "REGISTRY",
                subject: "registry",
                serverId: server.id,
                prefix: "registry/",
                scoping: "KEY",
                storageRevision: "test",
                encryptedCredential: CryptoUtils.encrypt("{}"),
            },
        });
        registry = memoryRegistry();
        server.registry = registry.route;
        server.streams.exec = (_replica, request, output) => {
            output.stdout(answer(request.command.at(-1) ?? ""));
            return { code: 0, signal: null, oomKilled: false, error: null };
        };
        return { appId, server };
    }

    /** The Agent takes its documents and reports its container running and ready; answers the Replica it runs. */
    async function agentApplies(server: FakeServer) {
        await agentWorkService.deliver(server.id);
        const document = server.latest("workloads.desired");
        if (!document) return undefined;
        const { replicas } = workloadsDesiredZodModel.parse(document.payload);
        server.journal.revision = document.revision;
        const ago = new Date(Date.now() - 60_000).toISOString();
        const changes = replicas.map((replica) => ({
            replica: replica.id,
            container: {
                id: replica.id,
                app: replica.app,
                environment: replica.environment,
                phase: replica.state === "STOP" ? "STOPPED" : "RUNNING",
                ready: replica.state !== "STOP",
                restarts: 0,
                crashes: 0,
                startedAt: ago,
                readySince: ago,
                lastExit: null,
                message: null,
                ports: [5432],
                address: "10.42.0.9",
            } satisfies AgentContainerStatus,
        }));
        const sent = await server.report(server.journal.events(changes));
        if (sent.status === 409) await server.report(server.journal.snapshot());
        await server.report(server.journal.heartbeat());
        return replicas.find(({ state }) => state === "RUN");
    }

    async function deploy(appId: string, server: FakeServer) {
        const deploymentId = await appService.buildAndDeploy(appId);
        // The worker's copy of images the Compute's registry lacks, which then deploys on.
        await deploymentImageCopyService.copy(appId, deploymentId);
        for (let round = 0; round < 20; round++) {
            await rolloutService.follow(appId);
            // The Agent made the Volume's image.
            await db().appVolume.updateMany({ where: { appId, state: "CREATING" }, data: { state: "READY" } });
            await agentApplies(server);
            if ((await db().rollout.count({ where: { appId, endedAt: null } })) === 0) break;
        }
        return deploymentId;
    }

    it("runs the major chosen, with no extension image until one is enabled, then mounts each without a restart", async () => {
        const { appId, server } = await seed();
        const app = await db().app.findUniqueOrThrow({ where: { id: appId } });
        expect(app).toMatchObject({ postgresMajor: 19, postgresExtensions: [] });
        expect(app.containerImageSource).toBe(
            `ghcr.io/fastploy/postgres:${postgresVersion(19)}@${fakeImageDigest(base)}`,
        );

        const first = await deploy(appId, server);
        expect(await db().appDeployment.findUniqueOrThrow({ where: { id: first } })).toMatchObject({
            status: "APPLIED",
            postgresMajor: 19,
            postgresExtensions: [],
        });
        const running = (await agentApplies(server)) as Replica;
        // The App names the release's image; its Servers pull the copy in the Compute's registry.
        expect(running.spec).toMatchObject({
            image: copyOf(`ghcr.io/fastploy/postgres:${postgresVersion(19)}@${fakeImageDigest(base)}`),
            imageMounts: { root: "/opt/fastploy/extensions", images: [] },
            preStop: ["sh", "-c", expect.stringContaining("CHECKPOINT")],
            gracePeriodSeconds: 60,
        });
        expect(running.spec.readiness?.command?.[2]).toContain("pg_isready");
        expect(running.spec.args).toContain("shared_preload_libraries=pg_stat_statements");

        // The list shows what the database could mount, and which of those restart it.
        const listed = await postgresExtensionService.list(appId);
        expect(listed.find(({ name }) => name === "vector")).toMatchObject({ defaultVersion: "", restarts: false });
        expect(listed.find(({ name }) => name === "pg_cron")).toMatchObject({ restarts: true });

        // pgvector: the running Replica's spec gains its image, and nothing else changes, so the Agent mounts it live.
        offered.add("vector");
        await postgresExtensionService.install(appId, "vector");
        const withVector = (await agentApplies(server)) as Replica;
        expect(withVector.id).toBe(running.id);
        expect(withVector.spec).toEqual({
            ...running.spec,
            imageMounts: {
                root: "/opt/fastploy/extensions",
                images: [{ name: "vector", image: copyOf(extensionImage("vector")) }],
            },
        });
        // Copied before the spec named it, by its digest's tag.
        expect(registry.references("fastploy/postgres")).toContain(
            fakeImageDigest(extensions.vector).replace(":", "-"),
        );
        expect(registry.references("fastploy/postgres")).not.toContain(
            fakeImageDigest(extensions.postgis).replace(":", "-"),
        );
        expect(statements).toContain('CREATE EXTENSION IF NOT EXISTS "vector" CASCADE');
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({
            postgresExtensions: ["vector"],
        });
        expect(await db().appDeployment.findUniqueOrThrow({ where: { id: first } })).toMatchObject({
            postgresExtensions: ["vector"],
        });

        // pg_cron must be preloaded: the settings change too, so the Agent starts the container again with them.
        offered.add("pg_cron");
        preloaded = ["pg_stat_statements", "pg_cron"];
        await postgresExtensionService.install(appId, "pg_cron");
        const withCron = (await agentApplies(server)) as Replica;
        expect(withCron.spec.args).toContain("shared_preload_libraries=pg_stat_statements,pg_cron");
        expect(withCron.spec.imageMounts?.images.map(({ name }) => name)).toEqual(["vector", "pg_cron"]);

        // The next deployment records and mounts the same set.
        const second = await deploy(appId, server);
        expect(await db().appDeployment.findUniqueOrThrow({ where: { id: second } })).toMatchObject({
            postgresMajor: 19,
            postgresExtensions: ["vector", "pg_cron"],
        });

        // Removed from every database, pgvector stops being mounted at the next deployment.
        await postgresExtensionService.remove(appId, "vector");
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({
            postgresExtensions: ["pg_cron"],
        });
    }, 60_000);

    const planned = (appId: string) =>
        db().plannedPostgresExtension.findMany({ where: { appId }, orderBy: { name: "asc" } });

    it("starts with the extensions chosen before the first deploy, mounted by it and created once it answers", async () => {
        const { appId, server } = await seed();
        const chosen = async () =>
            (await postgresExtensionService.list(appId))
                .filter((extension) => extension.planned)
                .map(({ name }) => name);
        expect(await chosen()).toEqual([]);
        // Two at once both count.
        await Promise.all(["vector", "pg_trgm"].map((name) => postgresExtensionService.install(appId, name)));
        await postgresExtensionService.install(appId, "pg_cron");
        await postgresExtensionService.remove(appId, "pg_cron");
        expect(await chosen()).toEqual(["pg_trgm", "vector"]);
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({
            postgresExtensions: ["vector"],
        });
        await expect(postgresExtensionService.install(appId, "timescaledb")).rejects.toThrow(
            "Fastploy's PostgreSQL doesn't include timescaledb.",
        );
        // Nothing runs to create them in yet.
        await plannedExtensionsService.createDue();
        expect(statements).toEqual([]);

        offered.add("vector");
        const deploymentId = await deploy(appId, server);
        const running = (await agentApplies(server)) as Replica;
        expect(running.spec.imageMounts?.images.map(({ name }) => name)).toEqual(["vector"]);
        const waiting = async () =>
            (await postgresExtensionService.list(appId))
                .filter((extension) => extension.waiting)
                .map(({ name }) => name);
        expect(await waiting()).toEqual(["pg_trgm", "vector"]);

        await plannedExtensionsService.createDue();
        expect(created).toEqual(new Set(["plpgsql", "pg_trgm", "vector"]));
        expect(await planned(appId)).toEqual([]);
        expect(dlog).toHaveBeenCalledWith(deploymentId, "Added the pgvector extension.");
        expect(await waiting()).toEqual([]);
    }, 60_000);

    it("keeps an extension that could not be created with the reason, and tries it again a minute later", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        const { appId, server } = await seed();
        await postgresExtensionService.install(appId, "pg_trgm");
        const deploymentId = await deploy(appId, server);
        const exec = server.streams.exec;
        server.streams.exec = (_replica, _request, output) => {
            output.stderr("ERROR:  permission denied to create extension");
            return { code: 1, signal: null, oomKilled: false, error: null };
        };
        const now = Date.now();
        await plannedExtensionsService.createDue(now);

        const problem = "PostgreSQL refused: permission denied to create extension.";
        expect(await planned(appId)).toEqual([expect.objectContaining({ name: "pg_trgm", problem })]);
        expect(dlog).toHaveBeenCalledWith(
            deploymentId,
            `Error: pg_trgm was not added: ${problem} It is tried again every minute.`,
        );

        server.streams.exec = exec;
        expect((await postgresExtensionService.list(appId)).find(({ name }) => name === "pg_trgm")).toMatchObject({
            waiting: true,
            problem,
        });
        await plannedExtensionsService.createDue(now + 30_000);
        expect(created.has("pg_trgm")).toBe(false);
        await plannedExtensionsService.createDue(now + 60_000);
        expect(created.has("pg_trgm")).toBe(true);
        expect(await planned(appId)).toEqual([]);
    }, 60_000);

    it("leaves nothing to deploy once the first Deployment of a database added with its default Backups is live", async () => {
        vi.stubEnv("FP_BACKUPS_R2_ACCOUNT_ID", "account");
        vi.stubEnv("FP_BACKUPS_R2_BUCKET", "fastploy-backups");
        vi.stubEnv("FP_BACKUPS_R2_ACCESS_KEY_ID", "parent");
        vi.stubEnv("FP_BACKUPS_R2_SECRET_ACCESS_KEY", "secret");
        const { appId, server } = await seed();
        const { environmentId, project } = await db().app.findUniqueOrThrow({
            where: { id: appId },
            select: { environmentId: true, project: { select: { organizationId: true } } },
        });
        await backupPolicyService.backUpNewApps(project.organizationId, [appId]);
        const schedules = { where: { appId }, orderBy: { createdAt: "asc" }, select: { kind: true } } as const;
        expect(await db().backupPolicy.findMany(schedules)).toEqual([
            { kind: "DATABASE_LOGICAL" },
            { kind: "POSTGRES_PHYSICAL" },
        ]);
        const pending = () => projectDeploymentService.getPending(project.organizationId, environmentId, [appId]);
        expect(await pending()).toMatchObject([{ appId, changes: ["New App"], isNew: true }]);

        await deploy(appId, server);
        expect(await pending()).toEqual([]);
        expect(await stagedChangesService.list(project.organizationId, environmentId, [appId])).toEqual({
            [appId]: [],
        });
    }, 60_000);

    it("answers a deploy at once while its image is copied to the Compute, then deploys on once it is there", async () => {
        const { appId } = await seed();
        const deploymentId = await appService.buildAndDeploy(appId);
        const record = () => db().appDeployment.findUniqueOrThrow({ where: { id: deploymentId } });
        const baseCopy = fakeImageDigest(base).replace(":", "-");

        // Queued, and nothing copied while the request was open.
        expect(await record()).toMatchObject({ status: "PENDING", imageCopyStartedAt: expect.any(Date) });
        expect(registry.references("fastploy/postgres")).not.toContain(baseCopy);
        expect(imageCopySignal.publish).toHaveBeenCalledWith({ appId, deploymentId });
        expect(await deploymentService.getDeploymentHistoryEntryById(appId, deploymentId)).toMatchObject({
            status: "PENDING",
            imageCopy: "COPYING",
        });
        // The minute's pass over queued Deployments leaves it to the copy.
        await appService.reconcileDeploymentsForCompute(
            (
                await db().app.findUniqueOrThrow({
                    where: { id: appId },
                    select: { environment: { select: { computeId: true } } },
                })
            ).environment.computeId,
        );
        expect((await record()).status).toBe("PENDING");

        await deploymentImageCopyService.copy(appId, deploymentId);
        expect(registry.references("fastploy/postgres")).toContain(baseCopy);
        expect(await record()).toMatchObject({ status: "DEPLOYING", imageCopyStartedAt: null });
        expect(dlog).toHaveBeenCalledWith(
            deploymentId,
            expect.stringContaining("Copying the PostgreSQL image to your Compute."),
        );
        expect((await deploymentService.getDeploymentHistoryEntryById(appId, deploymentId))?.imageCopy).toBe(undefined);
    });

    it("starts a database on the images it runs while the Compute's registry is away", async () => {
        const { appId, server } = await seed();
        const live = await deploy(appId, server);
        server.registry = undefined;
        const statusOf = async (id: string) => (await db().appDeployment.findUniqueOrThrow({ where: { id } })).status;

        expect(await statusOf(live)).toBe("APPLIED");
        const again = await appService.redeployPrevious(appId, live, { trigger: "redeploy", triggeredBy: null });
        expect(await statusOf(again)).toBe("DEPLOYING");
    }, 60_000);

    it("waits for a registry that is away with images its Servers lack", async () => {
        const { appId, server } = await seed();
        const { route } = registry;
        server.registry = undefined;
        const deploymentId = await appService.buildAndDeploy(appId);
        const record = () => db().appDeployment.findUniqueOrThrow({ where: { id: deploymentId } });
        await deploymentImageCopyService.copy(appId, deploymentId);
        expect(await record()).toMatchObject({ status: "PENDING", imageStorageBusySince: expect.any(Date) });

        server.registry = route;
        await deploymentImageCopyService.copyAwaiting();
        expect((await record()).status).toBe("DEPLOYING");
    });

    it("fails the Deployment with the reason when its image cannot be copied to the Compute", async () => {
        const { appId } = await seed();
        // ghcr.io no longer serves the release's image.
        setFakeRegistry({ hosts: { "ghcr.io": { repositories: {} } } });
        const deploymentId = await appService.buildAndDeploy(appId);
        await deploymentImageCopyService.copy(appId, deploymentId);
        const failed = await db().appDeployment.findUniqueOrThrow({ where: { id: deploymentId } });
        expect(failed).toMatchObject({ status: "ERROR", failedStage: "IMAGE" });
        expect(failed.errorMessage).toMatch(
            /^The PostgreSQL image could not be copied to your Compute: .+ Deploy again to retry\.$/,
        );
    });

    it("waits for the Compute's image storage to free space, then copies the image and deploys on", async () => {
        const { appId } = await seed();
        const { computeId } = (
            await db().app.findUniqueOrThrow({ where: { id: appId }, select: { environment: true } })
        ).environment;
        const collecting = (at: Date | null) =>
            db().compute.update({ where: { id: computeId }, data: { registryCollectRequestedAt: at } });
        await collecting(new Date());
        const deploymentId = await appService.buildAndDeploy(appId);
        const record = () => db().appDeployment.findUniqueOrThrow({ where: { id: deploymentId } });

        await deploymentImageCopyService.copy(appId, deploymentId);
        expect(await record()).toMatchObject({ status: "PENDING", imageStorageBusySince: expect.any(Date) });
        expect(await deploymentService.getDeploymentHistoryEntryById(appId, deploymentId)).toMatchObject({
            imageCopy: "WAITING_FOR_STORAGE",
        });
        expect(registry.references("fastploy/postgres")).toEqual([]);
        expect(dlog).toHaveBeenCalledWith(
            deploymentId,
            expect.stringContaining("Waiting for your Compute's image storage"),
        );

        // The next minute's sweep, once the collection ended.
        await collecting(null);
        await deploymentImageCopyService.copyAwaiting();
        expect(registry.references("fastploy/postgres")).toContain(fakeImageDigest(base).replace(":", "-"));
        expect(await record()).toMatchObject({ status: "DEPLOYING", imageStorageBusySince: null });
    });

    it("fails a Deployment whose copy waited for the image storage past 30 minutes, saying so", async () => {
        const { appId } = await seed();
        const { computeId } = (
            await db().app.findUniqueOrThrow({ where: { id: appId }, select: { environment: true } })
        ).environment;
        await db().compute.update({ where: { id: computeId }, data: { registryCollectRequestedAt: new Date() } });
        const deploymentId = await appService.buildAndDeploy(appId);
        await db().appDeployment.update({
            where: { id: deploymentId },
            data: { imageStorageBusySince: new Date(Date.now() - 31 * 60_000) },
        });
        await deploymentImageCopyService.copy(appId, deploymentId);
        expect(await db().appDeployment.findUniqueOrThrow({ where: { id: deploymentId } })).toMatchObject({
            status: "ERROR",
            failedStage: "IMAGE",
            errorMessage:
                "Your Compute's image storage was not ready after 30 minutes, so the PostgreSQL image was not copied. Deploy again to retry.",
        });
    });

    it("answers an extension's enabling while the image storage frees space with when to try again", async () => {
        const { appId, server } = await seed();
        await deploy(appId, server);
        const { computeId } = (
            await db().app.findUniqueOrThrow({ where: { id: appId }, select: { environment: true } })
        ).environment;
        await db().compute.update({ where: { id: computeId }, data: { registryCollectRequestedAt: new Date() } });
        offered.add("vector");
        await expect(postgresExtensionService.install(appId, "vector")).rejects.toThrow(
            "The Compute's image storage is starting or freeing space, which takes a few minutes. Try again then.",
        );
        expect(statements).not.toContain('CREATE EXTENSION IF NOT EXISTS "vector" CASCADE');
    });

    it("refuses to enable an extension while the database deploys", async () => {
        const { appId, server } = await seed();
        await deploy(appId, server);
        const deploymentId = await appService.buildAndDeploy(appId);
        expect(deploymentId).toBeTruthy();
        await expect(postgresExtensionService.install(appId, "vector")).rejects.toThrow(
            "The database is deploying. Try again once the deployment finished.",
        );
    });
});

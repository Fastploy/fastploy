vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
// The spec drives the worker's passes itself, one at a time.
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));
// The worker copies a deploy's images into the Compute's registry as soon as it hears of it.
vi.mock("@/server/signals/image-copy.signal", () => ({
    imageCopySignal: {
        publish: async ({ appId, deploymentId }: { appId: string; deploymentId: string }) => {
            const { default: copies } = await import("@/worker/jobs/deployment-image-copy.service");
            await copies.copy(appId, deploymentId);
        },
    },
}));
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
import postgresUpgradeService from "@/server/apps/postgres-upgrade.service";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import rolloutService from "@/server/runtime/rollout.service";
import volumeService from "@/server/runtime/volume.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1/index";
import {
    type AgentContainerStatus,
    type AgentTaskRun,
    taskRunZodModel,
    workloadsDesiredZodModel,
} from "@/shared/agent-protocol/v1/runtime";
import { type PostgresMajor, postgresVersion } from "@/shared/postgres/postgres-catalog";
import { postgreAppTemplate } from "@/shared/templates/databases/postgres.template";

const MAJORS: PostgresMajor[] = [18, 19];
const EXTENSIONS = ["vector", "postgis"];
const bases: Record<number, FakeImage> = {
    18: { ports: ["5432/tcp"], revision: 18 },
    19: { ports: ["5432/tcp"], revision: 19 },
};
/** Each extension's image of each major, as ghcr.io serves it. */
const extensionImages = Object.fromEntries(
    MAJORS.flatMap((major) => EXTENSIONS.map((name) => [`${major}-${name}`, { layers: [`${major}-${name}`] }])),
) as Record<string, FakeImage>;
const baseImage = (major: PostgresMajor) =>
    `ghcr.io/fastploy/postgres:${postgresVersion(major)}@${fakeImageDigest(bases[major])}`;
const extensionImage = (major: PostgresMajor, name: string) =>
    `ghcr.io/fastploy/postgres:${major}-${name}@${fakeImageDigest(extensionImages[`${major}-${name}`])}`;
/** Its copy in the Compute's registry, which a Server pulls. */
const copyOf = (image: string) => image.replace("ghcr.io/", "registry.fastploy.internal/");
const images = () =>
    MAJORS.flatMap((major) => [
        `${major}=ghcr.io/fastploy/postgres@${fakeImageDigest(bases[major])}`,
        ...EXTENSIONS.map((name) => `${major}/${name}=${extensionImage(major, name)}`),
    ]).join(",");

type Work = { id: string; kind: string; payload: unknown };

const GIB = 1024 ** 3;

/** A storage report of a 100 GiB volume filesystem holding these 1 GiB images. */
function storageReport(images: string[], freeBytes = 100 * GIB): StorageReport {
    return {
        collectedAt: new Date().toISOString(),
        filesystem: {
            kind: "loop",
            device: "/dev/loop0",
            sizeBytes: 100 * GIB,
            usedBytes: 100 * GIB - freeBytes,
            freeBytes,
            reflink: true,
            directIo: true,
        },
        error: null,
        volumes: images.map((id) => ({ id, sizeBytes: GIB, allocatedBytes: GIB, snapshots: 0, mounted: false })),
        orphans: [],
        returned: [],
    } as StorageReport;
}

/**
 * PostgreSQL major upgrades in place against PostgreSQL and the FakeAgent: an 18 database with pgvector
 * and PostGIS is stopped, saved, cloned and upgraded by an Agent task, and only then runs 19 on the upgraded image; a
 * failed upgrade leaves it on 18 on its own image; Undo brings back the copy saved first.
 */
describe("PostgreSQL major upgrades", () => {
    const ctx = createPrismaTestContext("postgres-upgrade");
    const db = () => ctx.getDataAccess().client;
    let registryServer: Server;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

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
                                ...Object.fromEntries(MAJORS.map((major) => [postgresVersion(major), bases[major]])),
                                ...extensionImages,
                            },
                        },
                    },
                },
            },
        });
        vi.stubEnv("BETTER_AUTH_SECRET", "postgres-upgrade-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "postgres-upgrade-integration-gateway-key-1");
        vi.stubEnv("FP_POSTGRES_IMAGES", images());
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** An 18 database with pgvector and PostGIS, deployed on the FakeAgent's Server. */
    async function seed() {
        fake = await startFakeAgent({
            servers: 1,
            capabilities: ["workloads", "volume.images", "volume.snapshots", "tasks"],
        });
        await db().computeNode.updateMany({
            where: { computeId: fake.computeId },
            data: {
                cpuMillis: 4000,
                memoryBytes: BigInt(8 * 1024 ** 3),
                storageReport: storageReport([]),
            },
        });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Upgrades",
            compute.organizationId,
            compute.id,
        );
        const [appId] = await appTemplateService.createAppFromTemplate(
            project.id,
            environment.id,
            withVersion(structuredClone(postgreAppTemplate), "18"),
        );
        await db().app.update({ where: { id: appId }, data: { postgresExtensions: EXTENSIONS } });
        const [server] = fake.servers;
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
        server.registry = memoryRegistry().route;
        server.streams.exec = (_replica, _request, output) => {
            output.stdout("");
            return { code: 0, signal: null, oomKilled: false, error: null };
        };
        await appService.buildAndDeploy(appId);
        await settle(appId, server);
        const volume = await db().appVolume.findFirstOrThrow({ where: { appId } });
        return { appId, server, volume };
    }

    /** The Agent applies its documents and reports each container as they ask: running and ready, or stopped. */
    async function agentApplies(server: FakeServer) {
        await agentWorkService.deliver(server.id);
        const document = server.latest("workloads.desired");
        if (!document) return [];
        const { replicas } = workloadsDesiredZodModel.parse(document.payload);
        server.journal.revision = document.revision;
        const ago = new Date(Date.now() - 60_000).toISOString();
        const changes = replicas.map((replica) => ({
            replica: replica.id,
            container: {
                id: replica.id,
                app: replica.app,
                environment: replica.environment,
                phase: replica.state === "RUN" ? "RUNNING" : "STOPPED",
                ready: replica.state === "RUN",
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
        return replicas;
    }

    /** Follows the App's rollouts until none is open, the Agent applying each step. */
    async function settle(appId: string, server: FakeServer) {
        for (let round = 0; round < 20; round++) {
            await rolloutService.follow(appId);
            await db().appVolume.updateMany({ where: { appId, state: "CREATING" }, data: { state: "READY" } });
            await agentApplies(server);
            if ((await db().rollout.count({ where: { appId, endedAt: null } })) === 0) return;
        }
        throw new Error("The rollout did not settle.");
    }

    /** Delivers the Server's work until it received an item of the kind it had not. */
    async function next(server: FakeServer, kind: AgentWorkItem["kind"], seen: Set<string>): Promise<Work> {
        for (let round = 0; round < 50; round++) {
            await agentWorkService.deliver(server.id);
            const item = server.operations(kind).find(({ id }) => !seen.has(id));
            if (item) {
                seen.add(item.id);
                return item as Work;
            }
            await new Promise((resolve) => setImmediate(resolve));
        }
        throw new Error(`The Server received no ${kind} item.`);
    }

    async function succeed(server: FakeServer, item: Work, data: unknown = null) {
        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "SUCCEEDED",
            output: null,
            error: null,
            data: data as never,
        });
    }

    /** The upgrade started and the database stopped: the Server saves the Volume and clones the copy. */
    async function upgradeToTask(appId: string, server: FakeServer, seen: Set<string>) {
        const upgrade = await postgresUpgradeService.start(appId, 19, null);
        expect(upgrade).toMatchObject({ kind: "UPGRADE", fromMajor: 18, toMajor: 19, phase: "STOPPING" });
        // The database's container stops; the worker's tick then saves the Volume.
        const stopped = await agentApplies(server);
        expect(stopped.filter(({ app }) => app === appId).every(({ state }) => state === "STOP")).toBe(true);
        await postgresUpgradeService.reconcile(upgrade.id);
        const saving = await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } });
        expect(saving.phase).toBe("SAVING");
        const snapshot = await db().volumeSnapshot.findUniqueOrThrow({ where: { id: saving.snapshotId ?? "" } });
        expect(snapshot.kind).toBe("PRE_UPGRADE");

        const save = await next(server, "volume.snapshot", seen);
        expect(save.payload).toMatchObject({ snapshot: snapshot.name });
        await succeed(server, save, { sizeBytes: 1024 ** 3, blockedMicroseconds: 1200 });
        const clone = await next(server, "volume.clone", seen);
        expect(clone.payload).toMatchObject({ volume: upgrade.replacementHandle, snapshot: snapshot.name });
        await succeed(server, clone);
        // The Agent reports the clone at once: it is the upgrade's, so it is not quarantined.
        const { handle } = await db().appVolume.findUniqueOrThrow({ where: { id: upgrade.volumeId } });
        await serverStorageService.recordReport(server.id, storageReport([handle, upgrade.replacementHandle]));
        expect(await volumeService.workFor(server.id)).toEqual([]);
        const task = await next(server, "task.run", seen);
        return { upgrade, snapshot, task };
    }

    /** The upgrade's task ends on the Server as the Agent reports it; the worker's tick then reads its end. */
    async function taskEnds(server: FakeServer, item: Work, upgradeId: string, exitCode: number, output: string) {
        const data = { address: null, exitCode, oomKilled: false, timedOut: false, cancelled: false, fenced: false };
        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "RUNNING",
            output: null,
            error: null,
            data: { ...data, exitCode: null },
        });
        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: exitCode === 0 ? "SUCCEEDED" : "FAILED",
            output,
            error: exitCode === 0 ? null : `The command exited with code ${exitCode}.`,
            data,
        });
        await postgresUpgradeService.reconcile(upgradeId);
    }

    /** The database's daily and continuous Backup schedules, on 18. */
    async function schedules(appId: string) {
        const app = await db().app.findUniqueOrThrow({
            where: { id: appId },
            include: { environment: true, project: true },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                name: "Backups",
                organizationId: app.project.organizationId,
                bucketName: "test",
                endpoint: "https://storage.example.test",
                region: "test",
                encryptedAccessKeyId: "test",
                encryptedSecretKey: "test",
            },
        });
        for (const kind of ["DATABASE_LOGICAL", "POSTGRES_PHYSICAL"] as const)
            await db().backupPolicy.create({
                data: {
                    organizationId: app.project.organizationId,
                    computeId: app.environment.computeId,
                    environmentId: app.environmentId,
                    appId,
                    storageConnectionId: storage.id,
                    name: kind,
                    kind,
                    enabled: false,
                    databaseEngine: "POSTGRESQL",
                    databaseVersion: "18",
                    schedule: "0 3 * * *",
                    encryptedRecoveryKey: "test",
                },
            });
        return async () =>
            Object.fromEntries(
                (
                    await db().backupPolicy.findMany({
                        where: { appId },
                        select: { kind: true, databaseVersion: true, walGeneration: true, walGenerationAt: true },
                    })
                ).map(({ kind, ...policy }) => [kind, policy]),
            );
    }

    it("offers no upgrade to a database that never ran, as its version is still only a choice", async () => {
        fake = await startFakeAgent({ servers: 1, capabilities: ["workloads"] });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Staged",
            compute.organizationId,
            compute.id,
        );
        const [appId] = await appTemplateService.createAppFromTemplate(
            project.id,
            environment.id,
            withVersion(structuredClone(postgreAppTemplate), "18"),
        );
        expect(await postgresUpgradeService.status(appId)).toMatchObject({ major: 18, next: null, undo: null });
        await expect(postgresUpgradeService.start(appId, 19, null)).rejects.toThrow("Deploy the database first.");
    });

    it("upgrades an 18 database with pgvector and PostGIS to 19 on a clone, then Undo brings 18 back", async () => {
        const { appId, server, volume } = await seed();
        const policies = await schedules(appId);
        const seen = new Set<string>();
        expect(await postgresUpgradeService.status(appId)).toMatchObject({
            major: 18,
            next: { major: 19, version: postgresVersion(19) },
            undo: null,
        });

        const { upgrade, snapshot, task } = await upgradeToTask(appId, server, seen);
        // While it runs, the database takes no other change.
        await expect(appService.buildAndDeploy(appId)).rejects.toThrow("This database is being upgraded.");

        // The task: 19's image runs pg_upgrade on the clone, with 18's binaries and each extension of both mounted.
        const run = taskRunZodModel.parse(task.payload) as AgentTaskRun;
        expect(run.spec).toMatchObject({
            image: copyOf(baseImage(19)),
            command: ["fastploy-upgrade-postgres"],
            volumes: [{ volume: upgrade.replacementHandle, path: volume.containerMountPath, readOnly: false }],
            imageMounts: {
                root: "/opt/fastploy/extensions",
                images: [
                    { name: "postgres-18", image: copyOf(baseImage(18)) },
                    { name: "18-vector", image: copyOf(extensionImage(18, "vector")) },
                    { name: "18-postgis", image: copyOf(extensionImage(18, "postgis")) },
                    { name: "vector", image: copyOf(extensionImage(19, "vector")) },
                    { name: "postgis", image: copyOf(extensionImage(19, "postgis")) },
                ],
            },
        });
        const args = run.spec.args ?? [];
        const separator = args.indexOf("--");
        expect(args.slice(0, 2)).toEqual(["--from", "/opt/fastploy/extensions/postgres-18"]);
        expect(args.slice(2, separator).join(" ")).toContain("/opt/fastploy/extensions/18-postgis");
        expect(args.slice(separator + 1).join(" ")).toContain("/opt/fastploy/extensions/postgis");
        expect(args.slice(separator + 1).join(" ")).not.toContain("18-postgis");
        // Until the task ends, the database keeps its major and its Volume its image.
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ postgresMajor: 18 });
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle).toBe(volume.handle);

        await taskEnds(server, task, upgrade.id, 0, "PostgreSQL 19.0 upgraded");
        expect(await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } })).toMatchObject({
            status: "COMPLETED",
            phase: "SWAPPED",
            activeAppId: null,
        });
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ postgresMajor: 19 });
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle).toBe(
            upgrade.replacementHandle,
        );
        expect(await db().volumeDeletion.findUnique({ where: { handle: volume.handle } })).not.toBeNull();
        // Its Backups are taken on 19 now; Continuous PostgreSQL starts a new WAL generation, from a full Backup, at
        // the upgrade.
        const finished = await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } });
        expect(await policies()).toEqual({
            DATABASE_LOGICAL: expect.objectContaining({ databaseVersion: postgresVersion(19), walGenerationAt: null }),
            POSTGRES_PHYSICAL: {
                databaseVersion: postgresVersion(19),
                walGeneration: 2,
                walGenerationAt: finished.finishedAt,
            },
        });

        // Deployed again on 19, with the same extensions.
        await settle(appId, server);
        const upgraded = await db().appDeployment.findFirstOrThrow({
            where: { appId, status: "APPLIED" },
            orderBy: { createdAt: "desc" },
        });
        expect(upgraded).toMatchObject({ postgresMajor: 19, postgresExtensions: EXTENSIONS });
        const running = (await agentApplies(server)).find(({ app, state }) => app === appId && state === "RUN");
        expect(running?.spec.image).toBe(copyOf(baseImage(19)));
        expect(running?.spec.volumes[0]?.volume).toBe(upgrade.replacementHandle);

        // Undo: the copy saved before the upgrade, cloned into a new image, on 18 again.
        const status = await postgresUpgradeService.status(appId);
        expect(status).toMatchObject({ major: 19, next: null, undo: { upgradeId: upgrade.id } });
        expect(status?.undo?.until.getTime()).toBe(snapshot.createdAt.getTime() + 7 * 24 * 3_600_000);
        const { organizationId, id: computeId } = await db().compute.findFirstOrThrow({
            where: { id: fake?.computeId },
        });
        const emptied = await db().restoreRun.create({
            data: {
                organizationId,
                computeId,
                targetAppId: appId,
                status: "FAILED",
                databaseEmptied: true,
                finishedAt: new Date(),
            },
        });
        const undo = await postgresUpgradeService.undo(appId, null);
        const cloned = await next(server, "volume.clone", seen);
        expect(cloned.payload).toMatchObject({ volume: undo.replacementHandle, snapshot: snapshot.name });
        await succeed(server, cloned);
        expect(await db().postgresUpgrade.findUniqueOrThrow({ where: { id: undo.id } })).toMatchObject({
            kind: "UNDO",
            status: "COMPLETED",
            undoOfId: upgrade.id,
        });
        // The copy is older than a restore that left the database empty, so there is nothing of it left to undo.
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: emptied.id } })).toMatchObject({
            databaseEmptied: false,
        });
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ postgresMajor: 18 });
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle).toBe(
            undo.replacementHandle,
        );
        expect(await db().volumeDeletion.findUnique({ where: { handle: upgrade.replacementHandle } })).not.toBeNull();
        expect(await policies()).toMatchObject({
            DATABASE_LOGICAL: { databaseVersion: postgresVersion(18) },
            POSTGRES_PHYSICAL: { databaseVersion: postgresVersion(18), walGeneration: 3 },
        });
        await settle(appId, server);
        const back = (await agentApplies(server)).find(({ app, state }) => app === appId && state === "RUN");
        expect(back?.spec.image).toBe(copyOf(baseImage(18)));
        // Undone once: nothing to undo now, and 19 is offered again.
        expect(await postgresUpgradeService.status(appId)).toMatchObject({
            major: 18,
            next: { major: 19 },
            undo: null,
        });
        await expect(postgresUpgradeService.undo(appId, null)).rejects.toThrow("can't be undone");
    }, 90_000);

    it("waits while the Compute's image storage frees space, then upgrades, never failing for it", async () => {
        const { appId, server } = await seed();
        const seen = new Set<string>();
        const { computeId } = await db().environment.findFirstOrThrow({
            where: { apps: { some: { id: appId } } },
            select: { computeId: true },
        });
        const upgrade = await postgresUpgradeService.start(appId, 19, null);
        await agentApplies(server);
        await postgresUpgradeService.reconcile(upgrade.id);
        const saving = await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } });
        const save = await next(server, "volume.snapshot", seen);
        await succeed(server, save, { sizeBytes: 1024 ** 3, blockedMicroseconds: 1200 });
        await db().compute.update({ where: { id: computeId }, data: { registryCollectRequestedAt: new Date() } });
        await succeed(server, await next(server, "volume.clone", seen));
        const { handle } = await db().appVolume.findUniqueOrThrow({ where: { id: upgrade.volumeId } });
        await serverStorageService.recordReport(server.id, storageReport([handle, upgrade.replacementHandle]));
        await postgresUpgradeService.reconcile(upgrade.id);
        expect(saving.snapshotId).not.toBeNull();
        expect(await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } })).toMatchObject({
            status: "RUNNING",
            phase: "UPGRADING",
            taskId: null,
            error: null,
        });

        await db().compute.update({ where: { id: computeId }, data: { registryCollectRequestedAt: null } });
        await postgresUpgradeService.reconcile(upgrade.id);
        expect((await next(server, "task.run", seen)).kind).toBe("task.run");
    }, 90_000);

    it("leaves a database whose upgrade failed on 18, on its own image, running again", async () => {
        const { appId, server, volume } = await seed();
        const seen = new Set<string>();
        const { upgrade, snapshot, task } = await upgradeToTask(appId, server, seen);

        await taskEnds(
            server,
            task,
            upgrade.id,
            1,
            [
                "Checking for presence of required libraries                fatal",
                "",
                "Your installation references loadable libraries that are missing from the",
                "new installation.  You can add these libraries to the new installation,",
                "or remove the functions using them from the old installation.",
                "Failure, exiting",
                "fastploy-upgrade-postgres: pg_upgrade failed",
            ].join("\n"),
        );
        const failed = await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } });
        expect(failed).toMatchObject({ status: "FAILED", activeAppId: null });
        expect(failed.error).toBe(
            "The upgrade failed: Your installation references loadable libraries that are missing from the new installation. pg_upgrade failed. The database runs PostgreSQL 18 again, as it was.",
        );
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ postgresMajor: 18 });
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle).toBe(volume.handle);
        // The clone and the copy saved first go; there is nothing to undo.
        expect(await db().volumeDeletion.findUnique({ where: { handle: upgrade.replacementHandle } })).not.toBeNull();
        expect((await db().volumeSnapshot.findUniqueOrThrow({ where: { id: snapshot.id } })).state).toBe("DELETING");

        await settle(appId, server);
        const running = (await agentApplies(server)).find(({ app, state }) => app === appId && state === "RUN");
        expect(running?.spec.image).toBe(copyOf(baseImage(18)));
        expect(running?.spec.volumes[0]?.volume).toBe(volume.handle);
        expect(await postgresUpgradeService.status(appId)).toMatchObject({
            major: 18,
            next: { major: 19 },
            latest: { status: "FAILED" },
            undo: null,
        });
    }, 90_000);

    it("starts 18 again when its Server can't save the Volume after the stop", async () => {
        const { appId, server, volume } = await seed();
        const upgrade = await postgresUpgradeService.start(appId, 19, null);
        await agentApplies(server);
        await postgresUpgradeService.reconcile(upgrade.id);
        const save = await next(server, "volume.snapshot", new Set());
        const error = "a snapshot needs 20% of the filesystem free";
        await server.sendResult({ workId: save.id, attempt: 1, state: "FAILED", output: null, error, data: null });
        await postgresUpgradeService.reconcile(upgrade.id);

        expect(await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } })).toMatchObject({
            status: "FAILED",
            activeAppId: null,
            error: expect.stringMatching(/^Saving the Volume failed: .*The database runs PostgreSQL 18 again/),
        });
        await settle(appId, server);
        const running = (await agentApplies(server)).find(({ app, state }) => app === appId && state === "RUN");
        expect(running?.spec.image).toBe(copyOf(baseImage(18)));
        expect(running?.spec.volumes[0]?.volume).toBe(volume.handle);
    }, 60_000);

    it("refuses an upgrade its Server has no room to save or to copy, with the database still running", async () => {
        const { appId, server, volume } = await seed();
        const refuses = async (report: StorageReport, words: string) => {
            await db().computeNode.update({ where: { id: server.id }, data: { storageReport: report } });
            await expect(postgresUpgradeService.start(appId, 19, null)).rejects.toThrow(words);
            expect(await db().postgresUpgrade.count({ where: { appId } })).toBe(0);
            const replicas = (await agentApplies(server)).filter(({ app }) => app === appId);
            expect(replicas.map(({ state }) => state)).toEqual(["RUN"]);
        };
        await refuses(storageReport([volume.handle], 19 * GIB), "saving the Volume first needs 20%");
        const others = Array.from({ length: 100 }, (_, index) => `other-${index}`);
        await refuses(storageReport([volume.handle, ...others]), "the upgrade runs on a copy of the database's");

        // Room again, and the same upgrade starts.
        await db().computeNode.update({
            where: { id: server.id },
            data: { storageReport: storageReport([volume.handle]) },
        });
        await expect(postgresUpgradeService.start(appId, 19, null)).resolves.toMatchObject({ phase: "STOPPING" });
    }, 60_000);

    it("refuses an upgrade to anything but the next major, and a second one while one runs, as every other change", async () => {
        const { appId, server } = await seed();
        await expect(postgresUpgradeService.start(appId, 18, null)).rejects.toThrow(
            "This database upgrades to PostgreSQL 19 next.",
        );
        await postgresUpgradeService.start(appId, 19, null);
        await expect(postgresUpgradeService.start(appId, 19, null)).rejects.toThrow("This database is being upgraded.");
        await agentApplies(server);
    }, 60_000);
});

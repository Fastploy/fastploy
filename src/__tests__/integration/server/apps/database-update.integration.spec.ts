vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
// The spec drives the worker's passes itself, one at a time.
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: {
        setOwnerAppId: vi.fn(),
        catchErrosAndLog: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    },
    dlog: vi.fn(),
}));

import type { Server } from "node:http";
import { databaseOnAgent, GIB, storageReport } from "@/__tests__/database-on-agent.utils";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { type FakeImage, fakeImageDigest, setFakeRegistry, startFakeRegistry } from "@/__tests__/fake-registry.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import appTemplateService from "@/server/apps/app-template.service";
import { withVersion } from "@/server/apps/app-template.utils";
import databaseUpgradeService from "@/server/apps/database-upgrade.service";
import serverStorageService from "@/server/compute/server-storage.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import volumeService from "@/server/runtime/volume.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import volumeSnapshotService from "@/server/runtime/volume-snapshot.service";
import { closeListenConnection } from "@/server/signals/notify";
import type { AgentCapability } from "@/shared/agent-protocol/v1/capabilities";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mysqlAppTemplate } from "@/shared/templates/databases/mysql.template";

const releases: Record<string, FakeImage> = {
    "9.7.4": { ports: ["3306/tcp"], revision: 1 },
    "9.7.4.1": { ports: ["3306/tcp"], revision: 2 },
    "8.4.13.1": { ports: ["3306/tcp"], revision: 3 },
};
const image = (release: string) => `mysql:${release}@${fakeImageDigest(releases[release])}`;
/** As a Server pulls it. */
const pulled = (release: string) => `docker.io/library/${image(release)}`;
const registry = (tags: Record<string, FakeImage>) =>
    setFakeRegistry({
        hosts: { "registry-1.docker.io": { repositories: { "library/mysql": { private: false, tags } } } },
    });

/**
 * A database's update to the release its template offers, against PostgreSQL and the FakeAgent: it starts on a copy of
 * its Volume, ends once it runs there, returns to its own image and release when it does not, and Undo brings the copy
 * saved first back.
 */
describe("database updates", { timeout: 90_000 }, () => {
    const ctx = createPrismaTestContext("database-update");
    const db = () => ctx.getDataAccess().client;
    const { agentApplies, settle, next, succeed } = databaseOnAgent(db);
    const offered = mysqlAppTemplate.versions;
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
        registry(releases);
        vi.stubEnv("BETTER_AUTH_SECRET", "database-update-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "database-update-integration-gateway-key-1");
        mysqlAppTemplate.versions = [
            { release: "9.7.4.1", image: image("9.7.4.1"), updatesFrom: ["8.4"] },
            { release: "8.4.13.1", image: image("8.4.13.1") },
        ];
    });
    afterEach(async () => {
        mysqlAppTemplate.versions = offered;
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** A MySQL database on this release, running on the FakeAgent's Server, with a Backup schedule of its series. */
    async function seed(release: string, more: AgentCapability[] = []) {
        fake = await startFakeAgent({
            servers: 1,
            capabilities: ["workloads", "volume.images", "volume.snapshots", ...more],
        });
        await db().computeNode.updateMany({
            where: { computeId: fake.computeId },
            data: { cpuMillis: 4000, memoryBytes: BigInt(8 * GIB), storageReport: storageReport([]) },
        });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Updates",
            compute.organizationId,
            compute.id,
        );
        const [appId] = await appTemplateService.createAppFromTemplate(
            project.id,
            environment.id,
            withVersion(structuredClone(mysqlAppTemplate), "8.4"),
        );
        await db().app.update({ where: { id: appId }, data: { containerImageSource: image(release) } });
        const [server] = fake.servers;
        await appService.buildAndDeploy(appId);
        await settle(appId, server);
        const storage = await db().objectStorageConnection.create({
            data: {
                name: "Backups",
                organizationId: compute.organizationId,
                bucketName: "test",
                endpoint: "https://storage.example.test",
                region: "test",
                encryptedAccessKeyId: "test",
                encryptedSecretKey: "test",
            },
        });
        await db().backupPolicy.create({
            data: {
                organizationId: compute.organizationId,
                computeId: compute.id,
                environmentId: environment.id,
                appId,
                storageConnectionId: storage.id,
                name: "Daily",
                kind: "DATABASE_LOGICAL",
                enabled: false,
                databaseEngine: "MYSQL",
                databaseVersion: release.split(".").slice(0, 2).join("."),
                schedule: "0 3 * * *",
                encryptedRecoveryKey: "test",
            },
        });
        const volume = await db().appVolume.findFirstOrThrow({ where: { appId } });
        return { appId, server, volume };
    }

    const upgradeOf = (id: string) => db().databaseUpgrade.findUniqueOrThrow({ where: { id } });
    const appOf = (id: string) => db().app.findUniqueOrThrow({ where: { id } });
    const volumeOf = (id: string) => db().appVolume.findUniqueOrThrow({ where: { id } });
    const queued = async (handle: string) => (await db().volumeDeletion.count({ where: { handle } })) === 1;
    const scheduled = async (appId: string) =>
        (await db().backupPolicy.findFirstOrThrow({ where: { appId } })).databaseVersion;

    async function runs(appId: string, server: FakeServer) {
        const running = (await agentApplies(server)).filter(({ app, state }) => app === appId && state === "RUN");
        return running.map(({ spec }) => ({ image: spec.image, volume: spec.volumes[0]?.volume }));
    }

    /** Stopped, saved and copied, so its next Deployment starts the release on the copy. */
    async function updateToStart(appId: string, server: FakeServer, release: string, seen = new Set<string>()) {
        const { id } = await databaseUpgradeService.start(appId, release, "Ada");
        await agentApplies(server);
        await databaseUpgradeService.reconcile(id);
        await succeed(server, await next(server, "volume.snapshot", seen), { sizeBytes: GIB, blockedMicroseconds: 9 });
        await succeed(server, await next(server, "volume.clone", seen));
        return upgradeOf(id);
    }

    it("starts the offered release on a copy, ends once it runs, then Undo brings the saved copy back", async () => {
        const { appId, server, volume } = await seed("8.4.13.1");
        const seen = new Set<string>();
        expect(await databaseUpgradeService.status(appId)).toEqual({
            version: "8.4.13.1",
            next: { version: "9.7.4.1", release: "9.7.4.1" },
            blocked: null,
            newest: false,
            latest: null,
            undo: null,
        });

        const starting = await updateToStart(appId, server, "9.7.4.1", seen);
        expect(starting).toMatchObject({
            status: "RUNNING",
            phase: "STARTING",
            fromVersion: "8.4.13.1",
            toVersion: "9.7.4.1",
            previousHandle: volume.handle,
        });
        expect((await volumeOf(volume.id)).handle).toBe(starting.replacementHandle);
        // Its own image, which no Volume names meanwhile, is kept: neither deleted nor quarantined.
        await serverStorageService.recordReport(server.id, storageReport([volume.handle, starting.replacementHandle]));
        expect(await volumeService.workFor(server.id)).toEqual([]);
        await expect(appService.buildAndDeploy(appId)).rejects.toThrow("This database is being upgraded.");

        await settle(appId, server);
        await databaseUpgradeService.reconcileOpen();
        expect(await upgradeOf(starting.id)).toMatchObject({
            status: "COMPLETED",
            phase: "SWAPPED",
            activeAppId: null,
        });
        expect(await runs(appId, server)).toEqual([{ image: pulled("9.7.4.1"), volume: starting.replacementHandle }]);
        expect(await queued(volume.handle)).toBe(true);
        expect(await scheduled(appId)).toBe("9.7");
        expect(await databaseUpgradeService.status(appId)).toMatchObject({
            version: "9.7.4.1",
            next: null,
            newest: true,
            undo: { version: "8.4.13.1" },
        });

        const undo = await databaseUpgradeService.undo(appId, null);
        const cloned = await next(server, "volume.clone", seen);
        expect(cloned.payload).toMatchObject({ volume: undo.replacementHandle });
        await succeed(server, cloned);
        await settle(appId, server);
        expect(await upgradeOf(undo.id)).toMatchObject({ kind: "UNDO", status: "COMPLETED" });
        expect(await runs(appId, server)).toEqual([{ image: pulled("8.4.13.1"), volume: undo.replacementHandle }]);
        expect(await queued(starting.replacementHandle)).toBe(true);
        expect(await scheduled(appId)).toBe("8.4");
        expect(await databaseUpgradeService.status(appId)).toMatchObject({
            version: "8.4.13.1",
            next: { version: "9.7.4.1" },
            undo: null,
        });
    });

    it("returns to its own image and release when the offered one does not start", async () => {
        const { appId, server, volume } = await seed("9.7.4");
        const starting = await updateToStart(appId, server, "9.7.4.1");
        const rollBack = await settle(appId, server, () => ({
            phase: "BACKOFF",
            ready: false,
            restarts: 3,
            crashes: 3,
            message: "The container exited with code 1; it starts again in 40s.",
            lastExit: {
                code: 1,
                signal: null,
                oomKilled: false,
                finishedAt: new Date().toISOString(),
                output: "[ERROR] [MY-012526] [InnoDB] Upgrade is not supported",
            },
        }));
        // The worker's own rollback leaves the database to its update, which alone knows which data the version reads.
        expect(rollBack).toEqual([starting.deploymentId]);
        await deploymentCancelService.rollBackStopped(appId, starting.deploymentId ?? "");
        expect(await db().appDeployment.count({ where: { appId, trigger: "rollback" } })).toBe(0);

        await databaseUpgradeService.reconcileOpen();
        const failed = await upgradeOf(starting.id);
        expect(failed).toMatchObject({ status: "FAILED", activeAppId: null });
        expect(failed.error).toMatch(
            /^MySQL 9\.7\.4\.1 didn't start: .+\. The database goes back to MySQL 9\.7\.4, as it was\.$/,
        );
        expect((await appOf(appId)).containerImageSource).toBe(image("9.7.4"));
        expect(await volumeOf(volume.id)).toMatchObject({ handle: volume.handle, imageSize: 1024 });
        expect(await queued(starting.replacementHandle)).toBe(true);
        expect(await queued(volume.handle)).toBe(false);

        await settle(appId, server);
        expect(await runs(appId, server)).toEqual([{ image: pulled("9.7.4"), volume: volume.handle }]);
        expect(await databaseUpgradeService.status(appId)).toMatchObject({
            version: "9.7.4",
            next: { version: "9.7.4.1" },
            latest: { status: "FAILED" },
            undo: null,
        });
    });

    it("requests the Deployment again when its first request was lost", async () => {
        const { appId, server } = await seed("9.7.4");
        const deploy = vi.spyOn(appService, "buildAndDeploy").mockRejectedValueOnce(new Error("restarted"));
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const starting = await updateToStart(appId, server, "9.7.4.1");
        const asked = deploy.mock.calls.map(([, , deploymentId]) => deploymentId);
        expect(asked).toEqual([starting.deploymentId, starting.deploymentId]);
        log.mockRestore();
        deploy.mockRestore();

        await settle(appId, server);
        await databaseUpgradeService.reconcileOpen();
        expect(await upgradeOf(starting.id)).toMatchObject({ status: "COMPLETED" });
    });

    it("refuses, with the database running, what it can't move to and an image its registry does not have", async () => {
        const { appId, server } = await seed("9.7.4");
        const refuses = async (release: string, words: string) => {
            await expect(databaseUpgradeService.start(appId, release, null)).rejects.toThrow(words);
            expect(await runs(appId, server)).toHaveLength(1);
        };
        await refuses("8.4.13.1", "This database upgrades to MySQL 9.7.4.1 next.");
        registry({ "9.7.4": releases["9.7.4"] });
        await refuses("9.7.4.1", "mysql:9.7.4.1");
        registry(releases);

        // An image saved and not deployed is not what holds the data.
        await db().app.update({ where: { id: appId }, data: { containerImageSource: image("9.7.4.1") } });
        expect(await databaseUpgradeService.status(appId)).toMatchObject({
            version: "9.7.4",
            next: { version: "9.7.4.1" },
            blocked: "The database's image was changed and not deployed. Deploy or discard it first.",
        });
        await refuses("9.7.4.1", "The database's image was changed and not deployed.");
        await db().app.update({ where: { id: appId }, data: { containerImageSource: image("9.7.4") } });

        // An update copies the data's Volume alone, and the release would write to the other one too.
        const other = await db().appVolume.create({
            data: { appId, containerMountPath: "/var/log/mysql", size: 1024 },
        });
        await refuses("9.7.4.1", "the database also has one at /var/log/mysql");
        await db().appVolume.delete({ where: { id: other.id } });
        expect(await db().databaseUpgrade.count({ where: { appId } })).toBe(0);
    });

    it("needs no second room on a Server whose Agent counts the Volume and its copy once", async () => {
        const { appId, server, volume } = await seed("9.7.4", ["volume.cloneReplaces"]);
        const sizeBytes = GIB * 1.5;
        const reports = async (freeBytes: number) => {
            const report = storageReport([volume.handle], freeBytes);
            const filesystem = { ...report.filesystem, sizeBytes } as StorageReport["filesystem"];
            await db().computeNode.update({
                where: { id: server.id },
                data: { storageReport: { ...report, filesystem } },
            });
        };
        await reports(GIB / 2);
        await expect(databaseUpgradeService.start(appId, "9.7.4.1", null)).rejects.toThrow(
            "has 512 MB of Volume space free, and the upgrade may write the database's data once more, which takes 1 GB",
        );
        expect(await runs(appId, server)).toHaveLength(1);

        await reports(GIB * 1.2);
        const room = async () => (await volumeService.roomsOn(db(), [server.id])).get(server.id);
        const before = await room();
        const { id } = await databaseUpgradeService.start(appId, "9.7.4.1", null);
        await agentApplies(server);
        await databaseUpgradeService.reconcile(id);
        const seen = new Set<string>();
        await succeed(server, await next(server, "volume.snapshot", seen), { sizeBytes: GIB, blockedMicroseconds: 9 });
        const clone = await next(server, "volume.clone", seen);
        expect(clone.payload).toMatchObject({ replaces: volume.handle });
        expect(await room()).toBe(before);
        await succeed(server, clone);
        expect(await room()).toBe(before);
        await settle(appId, server);
        await databaseUpgradeService.reconcileOpen();
        expect(await upgradeOf(id)).toMatchObject({ status: "COMPLETED" });

        await db().volumeDeletion.deleteMany({ where: { serverId: server.id } });
        const { handle } = await volumeOf(volume.id);
        await db().computeNode.update({
            where: { id: server.id },
            data: { storageReport: storageReport([handle], GIB * 1.2) },
        });
        const undo = await databaseUpgradeService.undo(appId, null);
        const back = await next(server, "volume.clone", seen);
        expect(back.payload).toMatchObject({ volume: undo.replacementHandle, replaces: handle });
        await succeed(server, back);
        await settle(appId, server);
        expect(await upgradeOf(undo.id)).toMatchObject({ kind: "UNDO", status: "COMPLETED" });
    });

    it("refuses a stopped database, which would end its update without ever starting the release", async () => {
        const { appId } = await seed("9.7.4");
        await db().app.update({ where: { id: appId }, data: { desiredState: "STOPPED" } });
        expect(await databaseUpgradeService.status(appId)).toMatchObject({
            next: { version: "9.7.4.1" },
            blocked: "Start the database first.",
        });
        await expect(databaseUpgradeService.start(appId, "9.7.4.1", null)).rejects.toThrow("Start the database first.");
        expect(await db().databaseUpgrade.count({ where: { appId } })).toBe(0);
    });

    it("goes back when the Deployment that starts the release is cancelled, even as it rolls out", async () => {
        const { appId, server, volume } = await seed("9.7.4");
        const starting = await updateToStart(appId, server, "9.7.4.1");
        const deploymentId = starting.deploymentId ?? "";
        expect(await db().appDeployment.findUnique({ where: { id: deploymentId } })).toMatchObject({
            status: "DEPLOYING",
        });
        // Its copy goes when the update fails, so nothing saves it as the database's own.
        await expect(volumeSnapshotService.take(db(), volume.id, "RESTORE_POINT")).rejects.toThrow(
            "This database is being upgraded.",
        );

        await deploymentCancelService.cancel(appId, deploymentId, "Ada");
        await databaseUpgradeService.reconcileOpen();
        expect(await db().appDeployment.findUnique({ where: { id: deploymentId } })).toMatchObject({
            status: "CANCELLED",
        });
        expect(await upgradeOf(starting.id)).toMatchObject({
            status: "FAILED",
            error: "MySQL 9.7.4.1 didn't start: Its Deployment was cancelled. The database goes back to MySQL 9.7.4, as it was.",
        });
        await settle(appId, server);
        expect(await runs(appId, server)).toEqual([{ image: pulled("9.7.4"), volume: volume.handle }]);
    });

    it("goes back when its Deployment can't be requested, and requests the next one until it is", async () => {
        const { appId, server, volume } = await seed("9.7.4");
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const deploy = vi
            .spyOn(appService, "buildAndDeploy")
            .mockRejectedValue(new ServiceException("The Compute has no Server."));
        const { id } = await updateToStart(appId, server, "9.7.4.1");
        expect(await upgradeOf(id)).toMatchObject({ status: "RUNNING", phase: "STARTING" });

        const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
        await db().databaseUpgrade.update({ where: { id }, data: { updatedAt: minutesAgo(11) } });
        await databaseUpgradeService.reconcileOpen();
        expect(await upgradeOf(id)).toMatchObject({
            status: "FAILED",
            error: "MySQL 9.7.4.1 didn't start: The Compute has no Server. The database goes back to MySQL 9.7.4, as it was.",
        });
        deploy.mockRestore();
        log.mockRestore();

        await db().appDeployment.updateMany({ where: { appId }, data: { createdAt: minutesAgo(12) } });
        await db().databaseUpgrade.update({ where: { id }, data: { finishedAt: minutesAgo(2) } });
        await databaseUpgradeService.reconcileOpen();
        await databaseUpgradeService.reconcileOpen();
        // Requested once, so its rollout is never replaced by another of the same.
        expect(
            await db().appDeployment.count({
                where: { appId, createdAt: { gte: minutesAgo(2) }, trigger: "settings" },
            }),
        ).toBe(1);
        await settle(appId, server);
        expect(await runs(appId, server)).toEqual([{ image: pulled("9.7.4"), volume: volume.handle }]);
    });

    it("never rolls back to a Deployment from before the version changed", async () => {
        const { appId, server } = await seed("9.7.4");
        const before = await db().appDeployment.findFirstOrThrow({ where: { appId, status: "APPLIED" } });
        await updateToStart(appId, server, "9.7.4.1");
        await settle(appId, server);
        await databaseUpgradeService.reconcileOpen();
        const rollBack = db().$transaction((tx) =>
            appDeploymentService.reserveRetryInTransaction(tx, appId, before.id, "back", {
                trigger: "rollback",
                triggeredBy: "Ada",
            }),
        );
        await expect(rollBack).rejects.toThrow("from before the database's version changed");
    });
});

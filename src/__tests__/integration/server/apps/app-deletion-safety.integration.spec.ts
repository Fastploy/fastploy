// What App deletion does on the Compute and in the backup runner; the App, its schedules and their Backups are
// real rows.
const compute = vi.hoisted(() => ({ startSafety: vi.fn(), startVolumeBackup: vi.fn() }));
vi.mock("@/server/backups/backup-execution.service", () => ({ default: { startSafety: compute.startSafety } }));
vi.mock("@/server/backups/volume-backup.service", () => ({ default: { startFinal: compute.startVolumeBackup } }));
vi.mock("@/server/backups/postgres-wal-stream.service", () => ({ default: { remove: vi.fn() } }));
vi.mock("@/server/apps/connection-pooler.service", () => ({ default: { remove: vi.fn() } }));
vi.mock("@/server/jobs/app-job.service", () => ({ default: { deleteAllForApp: vi.fn() } }));
vi.mock("@/server/builds/build.service", () => ({ default: { cancelAllBuildsOfApp: vi.fn() } }));
vi.mock("@/server/builds/registry.service", () => ({ default: { purgeAppImages: vi.fn() } }));
vi.mock("@/server/apps/app-logs.service", () => ({ default: { deleteAllLogsForApp: vi.fn() } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: { deleteAllForApp: vi.fn(), setOwnerAppId: vi.fn() },
    dlog: vi.fn(),
}));

import { createGenerationTwoCompute } from "@/__tests__/agent-identity-test.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import appDeletionService from "@/server/apps/app-deletion.service";
import volumeRemovalService from "@/server/apps/volume-removal.service";

describe("deleting an App with a database or Volumes", () => {
    const ctx = createPrismaTestContext("app-deletion-safety");

    async function appWithBackups() {
        const client = ctx.getDataAccess().client;
        const { organization, compute: target } = await createGenerationTwoCompute("deletion-safety");
        const { project, environment } = await createTestProjectAndEnvironment(
            "deletion-safety",
            organization.id,
            target.id,
        );
        const server = await client.computeNode.create({
            data: {
                computeId: target.id,
                name: "server-1",
                status: "ACTIVE",
                generation: 2,
                identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                sealingPublicKey: `age1${crypto.randomUUID()}`,
                roles: ["general"],
            },
        });
        // The Volume's image was made on its Server, so it holds data a last Backup keeps.
        const app = await client.app.create({
            data: {
                name: "db",
                appType: "POSTGRES",
                projectId: project.id,
                environmentId: environment.id,
                appVolumes: {
                    create: {
                        containerMountPath: "/var/lib/postgresql/data",
                        size: 1024,
                        serverId: server.id,
                        state: "READY",
                    },
                },
            },
            include: { appVolumes: true },
        });
        const storage = await client.objectStorageConnection.create({
            data: {
                organizationId: organization.id,
                name: "Backups",
                bucketName: "backups",
                endpoint: "https://s3.example.test",
                region: "eu",
                encryptedAccessKeyId: "key",
                encryptedSecretKey: "secret",
            },
        });
        const schedule = (kind: string, volumeId?: string) =>
            client.backupPolicy.create({
                data: {
                    organizationId: organization.id,
                    computeId: target.id,
                    environmentId: environment.id,
                    appId: app.id,
                    volumeId,
                    storageConnectionId: storage.id,
                    name: kind,
                    kind,
                    schedule: "0 1 * * *",
                    encryptedRecoveryKey: "recovery-key",
                },
            });
        // A deployed App holds data worth a last Backup.
        await client.appDeployment.create({
            data: {
                id: `deployment-${app.id}`,
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
            },
        });
        const database = await schedule("DATABASE_LOGICAL");
        const volume = await schedule("VOLUME", app.appVolumes[0].id);
        // An earlier Volume Backup, and the Restore once taken from it.
        const earlier = await client.backupRun.create({
            data: {
                organizationId: organization.id,
                computeId: target.id,
                policyId: volume.id,
                status: "COMPLETED",
                artifact: {
                    create: { kind: "VOLUME", objectKey: "runs/earlier/volume.fpback", completedAt: new Date() },
                },
            },
            include: { artifact: true },
        });
        await client.restoreRun.create({
            data: {
                organizationId: organization.id,
                computeId: target.id,
                artifactId: earlier.artifact?.id as string,
                targetVolumeId: app.appVolumes[0].id,
                status: "COMPLETED",
            },
        });
        // What a started Backup leaves: a run of the schedule, as the runner then completes it.
        const started = (status: string) => async (_organizationId: string, policyId: string) =>
            client.backupRun.create({
                data: { organizationId: organization.id, computeId: target.id, policyId, trigger: "MANUAL", status },
            });
        return { client, app, database, volume, started };
    }

    beforeEach(() => vi.clearAllMocks());

    it("takes a last Backup of the database and its Volume first, then keeps every Backup record once the App is gone", async () => {
        const { client, app, database, volume, started } = await appWithBackups();
        compute.startSafety.mockImplementation(started("RUNNING"));
        compute.startVolumeBackup.mockImplementation(started("RUNNING"));

        await appDeletionService.deleteById(app.id);

        expect(compute.startSafety).toHaveBeenCalledWith(expect.any(String), database.id);
        expect(compute.startVolumeBackup).toHaveBeenCalledWith(expect.any(String), volume.id);
        expect(await client.app.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({
            deletionStatus: "PENDING",
            deletionAttempts: 0,
            deletionError: null,
        });

        // The Volume's image stays on its Server while its last Backup reads it.
        expect(await client.volumeDeletion.count()).toBe(0);
        await appDeletionService.reconcile(app.id);
        expect(await client.volumeDeletion.count()).toBe(0);

        await client.backupRun.updateMany({ where: { trigger: "MANUAL" }, data: { status: "COMPLETED" } });
        await appDeletionService.reconcile(app.id);

        expect(compute.startSafety).toHaveBeenCalledTimes(1);
        expect(await client.app.findUnique({ where: { id: app.id } })).toBeNull();
        const kept = await client.backupPolicy.findMany({ include: { runs: { include: { artifact: true } } } });
        expect(kept).toHaveLength(2);
        for (const schedule of kept)
            expect(schedule).toMatchObject({ appId: null, volumeId: null, environmentId: null, enabled: false });
        expect(kept.every(({ deletedAt }) => deletedAt)).toBe(true);
        expect(kept.find(({ id }) => id === volume.id)?.runs).toHaveLength(2);
        expect(await client.restoreRun.count()).toBe(1);
        // Only then is the image left to delete on its Server.
        expect(await client.volumeDeletion.findMany()).toEqual([
            expect.objectContaining({ handle: app.appVolumes[0].handle, serverId: app.appVolumes[0].serverId }),
        ]);
    });

    it("stops before deleting anything when the last Backup fails, and takes a new one when deleted again", async () => {
        const { client, app, started } = await appWithBackups();
        compute.startSafety.mockImplementation(started("FAILED"));
        compute.startVolumeBackup.mockImplementation(started("COMPLETED"));

        await appDeletionService.deleteById(app.id);
        await expect(appDeletionService.reconcile(app.id)).rejects.toThrow(
            "The Backup taken before deleting db failed, so nothing of it was deleted.",
        );
        expect(await client.app.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({
            deletionStatus: "FAILED",
        });

        compute.startSafety.mockImplementation(started("COMPLETED"));
        await new Promise((resolve) => setTimeout(resolve, 5));
        await appDeletionService.deleteById(app.id);
        await appDeletionService.reconcile(app.id);

        expect(compute.startSafety).toHaveBeenCalledTimes(2);
        expect(await client.app.findUnique({ where: { id: app.id } })).toBeNull();
    });

    it("gives the reconciler its tries back when deleted again, so a deletion asked after failed ones is not left waiting", async () => {
        const { client, app, started } = await appWithBackups();
        compute.startSafety.mockImplementation(started("RUNNING"));
        compute.startVolumeBackup.mockImplementation(started("RUNNING"));
        // Earlier deletions failed until the reconciler stopped retrying (MAX_DELETION_ATTEMPTS).
        await client.app.update({ where: { id: app.id }, data: { deletionStatus: "FAILED", deletionAttempts: 5 } });

        await appDeletionService.deleteById(app.id);

        // Waiting for its last Backups, the reconciler comes back each minute to finish it.
        expect(await client.app.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({
            deletionStatus: "PENDING",
            deletionAttempts: 0,
        });
    });

    it("deletes without a last Backup when asked after one failed", async () => {
        const { client, app, started } = await appWithBackups();
        compute.startSafety.mockImplementation(started("FAILED"));
        compute.startVolumeBackup.mockImplementation(started("COMPLETED"));

        await appDeletionService.deleteById(app.id);
        await expect(appDeletionService.reconcile(app.id)).rejects.toThrow("delete it without a last Backup");
        await appDeletionService.deleteById(app.id, { withoutLastBackup: true });

        expect(compute.startSafety).toHaveBeenCalledTimes(1);
        expect(await client.app.findUnique({ where: { id: app.id } })).toBeNull();
    });

    describe("one of its Volumes", () => {
        it("keeps its Backups and the key that opens them as a deleted schedule's does", async () => {
            const { client, app, volume } = await appWithBackups();

            await appService.deleteVolumeById(app.appVolumes[0].id);

            expect(await client.appVolume.count({ where: { appId: app.id } })).toBe(0);
            const kept = await client.backupPolicy.findUniqueOrThrow({
                where: { id: volume.id },
                include: { runs: { include: { artifact: true } } },
            });
            // Its App keeps the schedule, so whoever may change the App restores its Backups.
            expect(kept).toMatchObject({
                appId: app.id,
                volumeId: null,
                enabled: false,
                deletedAt: expect.any(Date),
                encryptedRecoveryKey: "recovery-key",
                runs: [{ status: "COMPLETED", artifact: { deletedAt: null } }],
            });
            expect(await client.restoreRun.count()).toBe(1);
        });

        it("takes a last Backup first, of the database whose data it holds too, and is gone once those ended", async () => {
            const { client, app, database, volume, started } = await appWithBackups();
            const [{ id, handle }] = app.appVolumes;
            compute.startSafety.mockImplementation(started("RUNNING"));
            compute.startVolumeBackup.mockImplementation(started("RUNNING"));
            const now = new Date();
            expect(await volumeRemovalService.plan(id, now)).toEqual({
                takesLastBackup: true,
                backups: 1,
                keptUntil: new Date(now.getTime() + 7 * 86_400_000),
            });

            expect(await volumeRemovalService.remove(id)).toBe(false);

            expect(compute.startSafety).toHaveBeenCalledWith(expect.any(String), database.id);
            expect(compute.startVolumeBackup).toHaveBeenCalledWith(expect.any(String), volume.id);
            await volumeRemovalService.continueRemovals();
            expect(await client.appVolume.findUniqueOrThrow({ where: { id } })).toMatchObject({
                deletionRequestedAt: expect.any(Date),
            });

            await client.backupRun.updateMany({ where: { trigger: "MANUAL" }, data: { status: "COMPLETED" } });
            await volumeRemovalService.continueRemovals();

            expect(await client.appVolume.findUnique({ where: { id } })).toBeNull();
            expect(await client.volumeDeletion.count({ where: { handle } })).toBe(1);
            expect(await client.backupRun.count({ where: { policyId: volume.id } })).toBe(2);
            // The database keeps its own schedule, as its App stays.
            expect(await client.backupPolicy.findUniqueOrThrow({ where: { id: database.id } })).toMatchObject({
                deletedAt: null,
                enabled: true,
            });
        });

        it("stays and says why when its last Backup failed, until deleted without one", async () => {
            const { client, app, started } = await appWithBackups();
            const [{ id }] = app.appVolumes;
            compute.startSafety.mockImplementation(started("COMPLETED"));
            compute.startVolumeBackup.mockImplementation(started("FAILED"));

            await volumeRemovalService.remove(id);
            await volumeRemovalService.continueRemovals();

            expect(await client.appVolume.findUniqueOrThrow({ where: { id } })).toMatchObject({
                deletionRequestedAt: null,
                deletionError: "Its last Backup failed. Its data was kept.",
            });
            expect(await volumeRemovalService.remove(id, { withoutLastBackup: true })).toBe(true);
            expect(compute.startVolumeBackup).toHaveBeenCalledTimes(1);
            expect(await client.appVolume.findUnique({ where: { id } })).toBeNull();
        });

        it("says nothing is kept once no schedule is on and no Backup left", async () => {
            const { client, app } = await appWithBackups();
            await client.backupPolicy.updateMany({ data: { enabled: false } });
            await client.backupArtifact.updateMany({ data: { deletedAt: new Date() } });

            expect(await volumeRemovalService.plan(app.appVolumes[0].id)).toMatchObject({
                takesLastBackup: false,
                backups: 0,
            });
            expect(await volumeRemovalService.remove(app.appVolumes[0].id)).toBe(true);
        });
    });
});

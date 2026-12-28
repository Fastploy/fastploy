import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import appService from "@/server/apps/app.service";
import backupPolicyRemovalService from "@/server/backups/backup-policy-removal.service";
import r2StorageService from "@/server/connections/r2-storage.service";

const mocks = vi.hoisted(() => ({ removePolicy: vi.fn(async () => undefined) }));
vi.mock("@/server/backups/backup-storage.service", async (original) => ({
    ...(await original<typeof import("@/server/backups/backup-storage.service")>()),
    default: { removePolicy: mocks.removePolicy },
}));

/** A deleted schedule on a person's own Storage Connection, which no other sweep lists. */
describe("Deleting a Backup schedule on own storage", () => {
    const ctx = createPrismaTestContext("backup-policy-removal");
    const db = () => ctx.getDataAccess().client;
    beforeEach(() => {
        mocks.removePolicy.mockReset().mockResolvedValue(undefined);
    });

    async function scheduleWithBackups() {
        const { organization, compute } = await createTestOrganizationAndCompute("backup-policy-removal");
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const app = await db().app.create({
            data: {
                name: "db",
                projectId: project.id,
                environmentId: environment.id,
                appType: "POSTGRES",
                containerImageSource: "postgres:18-alpine",
            },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId: organization.id,
                name: "Own bucket",
                bucketName: "acme-backups",
                endpoint: "https://s3.example.com",
                region: "auto",
                encryptedAccessKeyId: "encrypted",
                encryptedSecretKey: "encrypted",
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "Nightly",
                kind: "DATABASE_LOGICAL",
                schedule: "0 2 * * *",
                encryptedRecoveryKey: "encrypted",
            },
        });
        // One finished, one still under way: a run has its Backup's row from its start.
        for (const status of ["COMPLETED", "RUNNING"] as const)
            await db().backupRun.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    policyId: policy.id,
                    status,
                    artifact: {
                        create: { kind: "DATABASE_LOGICAL", codec: "NONE", objectKey: `${policy.id}/${status}` },
                    },
                },
            });
        return { id: policy.id, organizationId: organization.id, storageConnectionId: storage.id };
    }

    it("marks its Backups deleted, the one under way included, and clears its storage", async () => {
        const policy = await scheduleWithBackups();

        await expect(backupPolicyRemovalService.remove({ id: policy.id })).resolves.toBe(1);

        const runs = await db().backupRun.findMany({
            where: { policyId: policy.id },
            select: { status: true, artifact: { select: { deletedAt: true, deletionStatus: true } } },
            orderBy: { createdAt: "asc" },
        });
        const deleted = { deletedAt: expect.any(Date), deletionStatus: "COMPLETED" };
        expect(runs).toEqual([
            { status: "COMPLETED", artifact: deleted },
            { status: "CANCELLED", artifact: deleted },
        ]);
        expect(mocks.removePolicy.mock.calls).toEqual([[policy]]);
        // What the Backup under way still writes is cleared by the next day's round.
        await expect(backupPolicyRemovalService.clearOwnStorage()).resolves.toBe(1);
        expect(mocks.removePolicy.mock.calls).toEqual([[policy], [policy]]);
    });

    const DAY_MS = 24 * 60 * 60 * 1000;
    const oldBackupsAlerts = () => db().alert.findMany({ where: { kind: "BACKUP_CLEANUP_FAILED" } });

    it("keeps trying a storage that refuses, past a week, and has an Alert say so until it worked", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        const policy = await scheduleWithBackups();
        mocks.removePolicy.mockRejectedValue(new Error("Access Denied"));
        await backupPolicyRemovalService.remove({ id: policy.id });

        const monthLater = new Date(Date.now() + 30 * DAY_MS);
        await alertDetectionService.checkOldBackups();
        await expect(oldBackupsAlerts()).resolves.toEqual([]);
        await alertDetectionService.checkOldBackups(monthLater);
        const [alert] = await oldBackupsAlerts();
        expect(alert).toMatchObject({ subjectName: "Own bucket", resolvedAt: null });
        expect(alert.detail).toContain("Backups of a deleted schedule");
        expect(alert.detail).toContain("Access Denied");

        mocks.removePolicy.mockReset().mockResolvedValue(undefined);
        await backupPolicyRemovalService.clearOwnStorage(monthLater);
        expect(mocks.removePolicy.mock.calls).toContainEqual([policy]);
        await alertDetectionService.checkOldBackups(monthLater);
        expect((await oldBackupsAlerts())[0].resolvedAt).not.toBeNull();
        // Cleared and older than a week, it is left alone.
        mocks.removePolicy.mockClear();
        await backupPolicyRemovalService.clearOwnStorage(monthLater);
        expect(mocks.removePolicy.mock.calls).not.toContainEqual([policy]);
    });

    it("deletes a Storage Connection whose schedules are deleted, keeping their record but not its keys", async () => {
        const policy = await scheduleWithBackups();
        const remove = () => r2StorageService.deleteConnection(policy.organizationId, policy.storageConnectionId);
        await expect(remove()).rejects.toThrow("Remove Backup schedules using this Storage Connection");

        await backupPolicyRemovalService.remove({ id: policy.id });
        await expect(remove()).resolves.toEqual({ warning: null });

        const row = await db().objectStorageConnection.findUniqueOrThrow({ where: { id: policy.storageConnectionId } });
        expect(row).toMatchObject({ encryptedAccessKeyId: "", encryptedSecretKey: "", deletedAt: expect.any(Date) });
        await expect(db().backupRun.count({ where: { policyId: policy.id } })).resolves.toBe(2);
        await expect(remove()).rejects.toThrow("Storage Connection not found.");
        // Its name is free again.
        await db().objectStorageConnection.create({
            data: { ...row, id: undefined, deletedAt: null, name: "Own bucket" },
        });
    });

    it("names the folders a deleted Storage Connection still holds", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        const policy = await scheduleWithBackups();
        mocks.removePolicy.mockRejectedValue(new Error("Access Denied"));
        await backupPolicyRemovalService.remove({ id: policy.id });

        const { warning } = await r2StorageService.deleteConnection(policy.organizationId, policy.storageConnectionId);
        expect(warning).toContain(`organizations/${policy.organizationId}/backup-policies/${policy.id}/`);
        expect(warning).toContain("acme-backups");
    });

    it("keeps a Storage Connection a Compute's images are in", async () => {
        const policy = await scheduleWithBackups();
        await backupPolicyRemovalService.remove({ id: policy.id });
        const { computeId } = await db().backupPolicy.findUniqueOrThrow({ where: { id: policy.id } });
        await db().computeSetting.create({
            data: { computeId, name: "registryStorageLocation", value: policy.storageConnectionId },
        });

        await expect(
            r2StorageService.deleteConnection(policy.organizationId, policy.storageConnectionId),
        ).rejects.toThrow("keeps its images in this Storage Connection");
    });

    it("deletes a Volume's Backups with it, also one that was restored, and keeps the record of that restore", async () => {
        const { id, organizationId, storageConnectionId } = await scheduleWithBackups();
        const { appId, computeId } = await db().backupPolicy.findUniqueOrThrow({ where: { id } });
        const volume = await db().appVolume.create({
            data: { appId: appId as string, containerMountPath: "/data", size: 2048 },
        });
        await db().backupPolicy.update({ where: { id }, data: { kind: "VOLUME", volumeId: volume.id } });
        const artifact = await db().backupArtifact.findFirstOrThrow({ where: { run: { policyId: id } } });
        const restore = await db().restoreRun.create({
            data: { organizationId, computeId, artifactId: artifact.id, status: "COMPLETED" },
        });

        await appService.deleteVolumeById(volume.id);

        expect(mocks.removePolicy.mock.calls).toEqual([[{ id, organizationId, storageConnectionId }]]);
        await expect(db().appVolume.count({ where: { id: volume.id } })).resolves.toBe(0);
        await expect(db().backupPolicy.findUniqueOrThrow({ where: { id } })).resolves.toMatchObject({
            volumeId: null,
            deletedAt: expect.any(Date),
            storageClearedAt: expect.any(Date),
        });
        await expect(db().restoreRun.count({ where: { id: restore.id } })).resolves.toBe(1);
    });
});

// What App deletion does on the Compute and in the Backups' storage; the App, its schedules and their Backups are
// real rows.
const storage = vi.hoisted(() => ({ removePolicy: vi.fn() }));
vi.mock("@/server/backups/backup-storage.service", () => ({ default: { removePolicy: storage.removePolicy } }));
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
import appDeletionService from "@/server/apps/app-deletion.service";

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
        await client.appDeployment.create({
            data: {
                id: `deployment-${app.id}`,
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
                status: "APPLIED",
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
        // A Backup still running as the deletion is asked for.
        const running = await client.backupRun.create({
            data: { organizationId: organization.id, computeId: target.id, policyId: database.id, status: "RUNNING" },
        });
        return { client, app, database, volume, earlier, running, organization, project, environment, target };
    }

    beforeEach(() => {
        vi.clearAllMocks();
        storage.removePolicy.mockResolvedValue(undefined);
    });

    it("deletes the App at once, with its schedules' Backups and no Backup first, keeping the Restore records", async () => {
        const { client, app, database, volume, running } = await appWithBackups();

        await appDeletionService.deleteById(app.id);

        expect(await client.app.findUnique({ where: { id: app.id } })).toBeNull();
        expect(await client.backupRun.count({ where: { id: { not: running.id }, trigger: "MANUAL" } })).toBe(0);
        const kept = await client.backupPolicy.findMany({ include: { runs: { include: { artifact: true } } } });
        expect(kept).toHaveLength(2);
        for (const schedule of kept)
            expect(schedule).toMatchObject({ appId: null, volumeId: null, environmentId: null, enabled: false });
        expect(kept.every(({ deletedAt }) => deletedAt)).toBe(true);
        expect(kept.flatMap(({ runs }) => runs.flatMap(({ artifact }) => artifact ?? []))).toEqual([
            expect.objectContaining({ deletedAt: expect.any(Date), deletionStatus: "COMPLETED" }),
        ]);
        expect(await client.backupRun.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({
            status: "CANCELLED",
            activeKey: null,
        });
        expect(storage.removePolicy.mock.calls.map(([policy]) => policy.id).toSorted()).toEqual(
            [database.id, volume.id].toSorted(),
        );
        expect(await client.restoreRun.count()).toBe(1);
        expect(await client.volumeDeletion.findMany()).toEqual([
            expect.objectContaining({ handle: app.appVolumes[0].handle, serverId: app.appVolumes[0].serverId }),
        ]);
    });

    it("deletes the App even when its storage keeps the Backups, which the daily sweep then deletes", async () => {
        const { client, app } = await appWithBackups();
        storage.removePolicy.mockRejectedValue(new Error("storage unreachable"));
        vi.spyOn(console, "error").mockImplementation(() => undefined);

        await appDeletionService.deleteById(app.id);

        expect(await client.app.findUnique({ where: { id: app.id } })).toBeNull();
        expect(await client.backupPolicy.count({ where: { deletedAt: null } })).toBe(0);
    });

    it("refuses before anything while a database restored from its Backups was left empty", async () => {
        const { client, app, earlier, organization, project, environment, target } = await appWithBackups();
        const other = await client.app.create({
            data: { name: "other", appType: "POSTGRES", projectId: project.id, environmentId: environment.id },
        });
        await client.restoreRun.create({
            data: {
                organizationId: organization.id,
                computeId: target.id,
                artifactId: earlier.artifact?.id as string,
                targetAppId: other.id,
                status: "FAILED",
                databaseEmptied: true,
            },
        });

        await expect(appDeletionService.deleteById(app.id)).rejects.toThrow("A restore still needs these Backups.");

        expect(await client.app.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({ deletionStatus: null });
        expect(await client.backupPolicy.count({ where: { deletedAt: null } })).toBe(2);
        expect(await client.backupArtifact.count({ where: { deletedAt: null } })).toBe(1);
        expect(storage.removePolicy).not.toHaveBeenCalled();
    });
});

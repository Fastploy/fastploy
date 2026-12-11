const mocks = vi.hoisted(() => ({
    redeploy: vi.fn(),
    stopAll: vi.fn(),
    plan: vi.fn(),
    taskSpec: vi.fn(),
    reaches: vi.fn(),
}));
// Starting the Apps again deploys them, which these specs only count.
vi.mock("@/server/deployments/redeploy-as-last-ran.utils", () => ({ redeployAsLastRan: mocks.redeploy }));

import { startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import backupStorageService from "@/server/backups/backup-storage.service";
import postgresPhysicalRestoreService from "@/server/backups/postgres-physical-restore.service";
import { VOLUME_TASK_PATH } from "@/server/backups/volume-backup.service";
import volumeRestoreService, { SAVED_VOLUME_TASK_PATH } from "@/server/backups/volume-restore.service";
import volumeWorkService from "@/server/backups/volume-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import rolloutService from "@/server/runtime/rollout.service";
import volumeService from "@/server/runtime/volume.service";
import { imageBytes, type StorageReport } from "@/server/runtime/volume.utils";
import volumeSnapshotService from "@/server/runtime/volume-snapshot.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { type AgentTaskRun, taskRunZodModel } from "@/shared/agent-protocol/v1/runtime";
import { ServiceException } from "@/shared/model/service.exception.model";

const GIB = 1024 * 1024 * 1024;

/** A storage report of a volume filesystem of 10 GiB, with this much free. */
function report(freeBytes = 10 * GIB): StorageReport {
    return {
        collectedAt: new Date().toISOString(),
        filesystem: {
            kind: "loop",
            device: "/dev/loop0",
            sizeBytes: 10 * GIB,
            usedBytes: 10 * GIB - freeBytes,
            freeBytes,
            reflink: true,
            directIo: true,
        },
        error: null,
        volumes: [],
        orphans: [],
        returned: [],
    } as StorageReport;
}

/**
 * A Volume restore against PostgreSQL and a FakeAgent: its Apps stop before the Volume is saved, so Undo restore brings
 * back every write, and start again once it ended, however often their Server cannot take them at first.
 */
describe("A Volume restore", () => {
    const ctx = createPrismaTestContext("volume-restore");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "volume-restore-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "volume-restore-integration-gateway-key-01");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        mocks.redeploy.mockResolvedValue(true);
        vi.spyOn(rolloutService, "stopAll").mockImplementation(mocks.stopAll);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        mocks.redeploy.mockReset();
        mocks.stopAll.mockReset();
        mocks.plan.mockReset();
        mocks.taskSpec.mockReset();
        mocks.reaches.mockReset();
    });

    /** A running App whose 1 GiB Volume is made on a connected Server, restored to a restore point it took. */
    async function restoring() {
        fake = await startFakeAgent({ servers: 1 });
        const [server] = fake.servers;
        if (!server) throw new Error("a Server");
        await serverStorageService.recordReport(server.id, report());
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "volume-restore",
            organizationId,
            fake.computeId,
        );
        const app = await db().app.create({
            data: { name: "notes", projectId: project.id, environmentId: environment.id },
        });
        const volume = await db().appVolume.create({
            data: { appId: app.id, containerMountPath: "/data", size: 1024, serverId: server.id, state: "READY" },
        });
        await db().replica.create({
            data: {
                id: "replica-1",
                appId: app.id,
                environmentId: environment.id,
                serverId: server.id,
                phase: "RUNNING",
            },
        });
        const point = await volumeSnapshotService.take(db(), volume.id, "RESTORE_POINT");
        await taken(server.id, point.name, volume.handle);
        const restore = await volumeRestoreService.restoreSnapshot(organizationId, point.id);
        await volumeRestoreService.recordImage(server.id, restore.replacementHandle as string, "volume.clone", {
            state: "SUCCEEDED",
            error: null,
        });
        return { organizationId, serverId: server.id, app, volume, restore };
    }

    /** The Agent answers a snapshot it was asked for. */
    async function taken(serverId: string, snapshot: string, volume: string) {
        await volumeWorkService.recordResult(
            serverId,
            { kind: "volume.snapshot", payload: { volume, snapshot } },
            { state: "SUCCEEDED", error: null, data: { sizeBytes: GIB, blockedMicroseconds: 900 } },
        );
    }

    const restoreRun = (id: string) => db().restoreRun.findUniqueOrThrow({ where: { id } });

    /** The App's container stopped, the Volume was saved, and the restore swapped its image in. */
    async function swapped({ serverId, volume, restore }: Awaited<ReturnType<typeof restoring>>) {
        await db().replica.updateMany({ data: { phase: "STOPPED", desiredState: "STOP" } });
        await volumeRestoreService.reconcile(restore.id);
        const saving = await restoreRun(restore.id);
        const saved = await db().volumeSnapshot.findUniqueOrThrow({ where: { id: saving.preRestoreSnapshotId ?? "" } });
        await taken(serverId, saved.name, volume.handle);
        await volumeRestoreService.reconcile(restore.id);
        expect(await restoreRun(restore.id)).toMatchObject({ status: "COMPLETED", volumePhase: "SWAPPED" });
    }

    it("stops the Volume's Apps before it saves the Volume, so Undo restore brings back every write", async () => {
        const restored = await restoring();
        const { app, restore } = restored;

        // Nothing is saved while the App may still write.
        expect(await restoreRun(restore.id)).toMatchObject({
            volumePhase: "STOPPING",
            appIds: [app.id],
            preRestoreSnapshotId: null,
        });
        expect(mocks.stopAll).toHaveBeenCalledWith(app.id);
        await volumeRestoreService.reconcile(restore.id);
        expect(await restoreRun(restore.id)).toMatchObject({ volumePhase: "STOPPING", preRestoreSnapshotId: null });

        await db().replica.updateMany({ data: { phase: "STOPPED", desiredState: "STOP" } });
        await volumeRestoreService.reconcile(restore.id);
        const saving = await restoreRun(restore.id);
        expect(saving).toMatchObject({ volumePhase: "SAVING", preRestoreSnapshotId: expect.any(String) });
        expect(mocks.redeploy).not.toHaveBeenCalled();

        await swapped(restored);
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeRestore", expect.any(Date));
        expect((await restoreRun(restore.id)).appsStartedAt).toBeInstanceOf(Date);
    });

    /** A dump's restore that left the database of this App empty when it ended. */
    async function leftEmpty(targetAppId: string, finishedAt: Date) {
        const { organizationId, computeId } = await db().restoreRun.findFirstOrThrow({ where: { targetAppId } });
        return db().restoreRun.create({
            data: { organizationId, computeId, targetAppId, status: "FAILED", databaseEmptied: true, finishedAt },
        });
    }

    it("offers no Undo, which saves nothing first, of a restore that left a database empty once older data replaced it", async () => {
        const restored = await restoring();
        const [inThePoint, since] = [
            await leftEmpty(restored.app.id, new Date(Date.now() - 3_600_000)),
            await leftEmpty(restored.app.id, new Date()),
        ];

        await swapped(restored);

        expect(await restoreRun(since.id)).toMatchObject({ databaseEmptied: false });
        // The restore point was taken of the empty database, so that Undo still puts its data back.
        expect(await restoreRun(inThePoint.id)).toMatchObject({ databaseEmptied: true });
    });

    /** A Volume Backup of an App deleted `days` ago, and a Volume of another App in another Environment. */
    async function deletedAppsBackup(days: number) {
        fake = await startFakeAgent({ servers: 1 });
        const [server] = fake.servers;
        if (!server) throw new Error("a Server");
        await serverStorageService.recordReport(server.id, report());
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "elsewhere",
            organizationId,
            fake.computeId,
        );
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        const volume = await db().appVolume.create({
            data: { appId: app.id, containerMountPath: "/files", size: 1024, serverId: server.id, state: "READY" },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId,
                name: "Bucket",
                bucketName: "backups",
                endpoint: "https://s3.example.test",
                region: "eu",
                encryptedAccessKeyId: "key",
                encryptedSecretKey: "secret",
            },
        });
        const run = await db().backupRun.create({
            data: {
                organization: { connect: { id: organizationId } },
                compute: { connect: { id: fake.computeId } },
                status: "COMPLETED",
                policy: {
                    create: {
                        organizationId,
                        computeId: fake.computeId,
                        storageConnectionId: storage.id,
                        name: "Deleted App",
                        kind: "VOLUME",
                        schedule: "30 3 * * *",
                        enabled: false,
                        deletedAt: new Date(Date.now() - days * 86_400_000),
                        encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
                    },
                },
                artifact: {
                    create: { kind: "VOLUME", objectKey: "runs/last/artifact.data", completedAt: new Date() },
                },
            },
            include: { artifact: true },
        });
        return { organizationId, volume, artifactId: run.artifact?.id ?? "" };
    }

    it("restores a deleted App's Backup into another App's Volume for 7 days", async () => {
        const { organizationId, volume, artifactId } = await deletedAppsBackup(6);

        await volumeRestoreService.start(organizationId, artifactId, volume.id);

        expect(await db().restoreRun.findFirstOrThrow()).toMatchObject({
            artifactId,
            targetVolumeId: volume.id,
            status: "RUNNING",
        });
    });

    it("refuses a deleted App's Backup after 7 days, when its files are being deleted", async () => {
        const { organizationId, volume, artifactId } = await deletedAppsBackup(8);

        await expect(volumeRestoreService.start(organizationId, artifactId, volume.id)).rejects.toThrow(
            "This Backup is no longer available.",
        );
    });

    it("refuses a Backup retention is deleting", async () => {
        const { organizationId, volume, artifactId } = await deletedAppsBackup(1);
        await db().backupArtifact.update({ where: { id: artifactId }, data: { deletionStatus: "RUNNING" } });

        await expect(volumeRestoreService.start(organizationId, artifactId, volume.id)).rejects.toThrow(
            "This Backup is being deleted.",
        );
        expect(await db().restoreRun.count()).toBe(0);
    });

    it("starts the Apps again on each tick until the Volume's Server is connected and accepted their deploys", async () => {
        const restored = await restoring();
        const { serverId, app, restore } = restored;
        await db().agentSession.updateMany({ where: { serverId }, data: { closedAt: new Date() } });

        await swapped(restored);
        await volumeRestoreService.reconcileOpen();
        expect(mocks.redeploy).not.toHaveBeenCalled();
        expect((await restoreRun(restore.id)).appsStartedAt).toBeNull();

        await db().agentSession.updateMany({ where: { serverId }, data: { closedAt: null } });
        mocks.redeploy.mockResolvedValueOnce(false);
        await volumeRestoreService.reconcileOpen();
        expect((await restoreRun(restore.id)).appsStartedAt).toBeNull();

        await volumeRestoreService.reconcileOpen();
        expect((await restoreRun(restore.id)).appsStartedAt).toBeInstanceOf(Date);
        await volumeRestoreService.reconcileOpen();
        expect(mocks.redeploy).toHaveBeenCalledTimes(2);
        expect(mocks.redeploy).toHaveBeenLastCalledWith([app.id], "VolumeRestore", expect.any(Date));
    });

    it("starts the Apps again when a restore that stopped them is stopped", async () => {
        const { organizationId, app, restore } = await restoring();

        await volumeRestoreService.cancel(organizationId, restore.id);

        expect(await restoreRun(restore.id)).toMatchObject({ status: "CANCELLED", appsStartedAt: expect.any(Date) });
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeRestore", expect.any(Date));
    });

    it("counts no image queued for deletion against its Server's room, so Undo restore fits right after a restore", async () => {
        const restored = await restoring();
        const { serverId, volume } = restored;
        await swapped(restored);
        expect(await db().volumeDeletion.findUnique({ where: { handle: volume.handle } })).not.toBeNull();

        expect(await volumeService.roomOn(db(), serverId)).toBe(10 * GIB - imageBytes(1024));
    });

    it("refuses Undo restore before it stops anything while its Server could not save the Volume", async () => {
        const run = await restoring();
        await swapped(run);
        mocks.stopAll.mockClear();
        await serverStorageService.recordReport(run.serverId, report(1.5 * GIB));

        await expect(volumeRestoreService.undo(run.organizationId, run.restore.id)).rejects.toThrow(
            "Only 1.5 GB of its Server's 10 GB of Volume space is free",
        );

        expect(await db().restoreRun.count()).toBe(1);
        expect(mocks.stopAll).not.toHaveBeenCalled();
    });

    it("deletes a moved Volume's kept copy early once its Server needs the room the copy takes", async () => {
        const { serverId, app } = await restoring();
        await db().volumeDeletion.create({
            data: {
                handle: "kept-copy",
                serverId,
                sizeBytes: BigInt(2 * GIB),
                notBefore: new Date(Date.now() + 24 * 3_600_000),
            },
        });
        const deletes = async () =>
            (await volumeService.workFor(serverId))
                .filter(({ kind }) => kind === "volume.delete")
                .map(({ payload }) => payload.volume);
        expect(await deletes()).not.toContain("kept-copy");

        await db().appVolume.create({
            data: { appId: app.id, containerMountPath: "/media", size: 7 * 1024, serverId, state: "READY" },
        });

        expect(await deletes()).toContain("kept-copy");
    });

    /**
     * A running PostgreSQL database with a Continuous Backup. Its chain, how far its archive reaches and its runner's
     * spec are the restore service's own (postgres-physical-restore.service.unit.spec.ts); only the order counts here.
     */
    async function continuousDatabase() {
        fake = await startFakeAgent({ servers: 1 });
        const [server] = fake.servers;
        if (!server) throw new Error("a Server");
        await serverStorageService.recordReport(server.id, report());
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "postgres-latest-restore",
            organizationId,
            fake.computeId,
        );
        const app = await db().app.create({
            data: { name: "ledger", appType: "POSTGRES", projectId: project.id, environmentId: environment.id },
        });
        const volume = await db().appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: "/var/lib/fp-postgres",
                size: 1024,
                serverId: server.id,
                state: "READY",
            },
        });
        await db().replica.create({
            data: {
                id: "ledger-1",
                appId: app.id,
                environmentId: environment.id,
                serverId: server.id,
                phase: "RUNNING",
            },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId,
                name: "Bucket",
                bucketName: "backups",
                endpoint: "https://storage.test",
                region: "auto",
                encryptedAccessKeyId: CryptoUtils.encrypt("access"),
                encryptedSecretKey: CryptoUtils.encrypt("secret"),
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId,
                computeId: fake.computeId,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "ledger continuous backups",
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 3 * * *",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
            },
        });
        const { artifact } = await db().backupRun.create({
            data: {
                organizationId,
                computeId: fake.computeId,
                policyId: policy.id,
                status: "COMPLETED",
                artifact: {
                    create: {
                        kind: "POSTGRES_PHYSICAL_FULL",
                        objectKey: `organizations/${organizationId}/backup-policies/${policy.id}/runs/full/artifact.data`,
                        completedAt: new Date(),
                        walGeneration: 1,
                        timelineId: "1",
                        walEnd: "0/3000000",
                        codec: "ZSTD",
                        rawSizeBytes: BigInt(64 * 1024 ** 2),
                    },
                },
            },
            include: { artifact: true },
        });
        if (!artifact) throw new Error("a Backup");
        mocks.plan.mockResolvedValue({ volumeId: volume.id, environmentId: environment.id, recoveryMode: "LATEST" });
        mocks.taskSpec.mockResolvedValue({ action: "PHYSICAL_RESTORE" });
        vi.spyOn(backupStorageService, "walBytesAfter").mockResolvedValue(32 * 1024 ** 2);
        vi.spyOn(postgresPhysicalRestoreService, "plan").mockImplementation(mocks.plan);
        vi.spyOn(postgresPhysicalRestoreService, "taskSpec").mockImplementation(mocks.taskSpec);
        vi.spyOn(postgresPhysicalRestoreService, "assertArchiveReaches").mockImplementation(mocks.reaches);
        return { organizationId, server, app, volume, policyId: policy.id, artifactId: artifact.id };
    }

    async function restoringToLatest() {
        const { organizationId, server, app, volume, artifactId } = await continuousDatabase();
        const restore = await volumeRestoreService.startPostgres(organizationId, artifactId, app.id, {
            mode: "LATEST",
        });
        await volumeRestoreService.recordImage(server.id, restore.replacementHandle as string, "volume.create", {
            state: "SUCCEEDED",
            error: null,
        });
        return { serverId: server.id, app, volume, artifactId, restore };
    }

    const volumeOf = (id: string) => db().appVolume.findUniqueOrThrow({ where: { id } });

    /** The database stopped and was saved: the restore's task runs, and answers its payload. */
    async function savedAndRestoring({ serverId, volume, restore }: Awaited<ReturnType<typeof restoringToLatest>>) {
        await db().replica.updateMany({ data: { phase: "STOPPED", desiredState: "STOP" } });
        await volumeRestoreService.reconcile(restore.id);
        const saving = await restoreRun(restore.id);
        expect(saving).toMatchObject({ volumePhase: "SAVING", taskId: null });
        expect(await db().task.count()).toBe(0);
        const saved = await db().volumeSnapshot.findUniqueOrThrow({ where: { id: saving.preRestoreSnapshotId ?? "" } });
        await taken(serverId, saved.name, volume.handle);
        await volumeRestoreService.reconcile(restore.id);
        const restoring = await restoreRun(restore.id);
        expect(restoring).toMatchObject({ volumePhase: "RESTORING", taskId: expect.any(String) });
        const task = await db().task.findUniqueOrThrow({ where: { id: restoring.taskId ?? "" } });
        return { saved, task, payload: taskRunZodModel.parse(task.payload) as AgentTaskRun };
    }

    /** The runner's last line, as its task ends. */
    const runnerEnded = (taskId: string, state: "SUCCEEDED" | "FAILED", line: object) =>
        db().task.update({
            where: { id: taskId },
            data: { state, finishedAt: new Date(), output: `replaying\n${JSON.stringify({ version: 1, ...line })}` },
        });

    it("restores a database to its latest data only once it stopped and was saved, reading where it stopped from that copy", async () => {
        const restored = await restoringToLatest();
        const { app, volume, artifactId, restore } = restored;

        // The database stops before anything reads its WAL archive, so the archive gets every commit until the stop.
        expect(await restoreRun(restore.id)).toMatchObject({
            volumePhase: "STOPPING",
            appIds: [app.id],
            taskId: null,
            preRestoreSnapshotId: null,
        });
        expect(mocks.stopAll).toHaveBeenCalledWith(app.id);
        await volumeRestoreService.reconcile(restore.id);
        expect(await db().task.count()).toBe(0);

        const { saved, task, payload } = await savedAndRestoring(restored);
        const emptied = await leftEmpty(app.id, new Date());
        expect(payload.spec.volumes).toEqual([
            { volume: restore.replacementHandle, path: VOLUME_TASK_PATH, readOnly: false, snapshot: null },
            { volume: volume.handle, path: SAVED_VOLUME_TASK_PATH, readOnly: true, snapshot: saved.name },
        ]);
        expect(mocks.taskSpec).toHaveBeenCalledWith(
            expect.objectContaining({ id: restore.id }),
            VOLUME_TASK_PATH,
            app.id,
            SAVED_VOLUME_TASK_PATH,
        );

        // The recovered Volume swaps in without stopping the database again, with where it stopped.
        const stops = mocks.stopAll.mock.calls.length;
        const recoveredAt = "2026-12-09T16:49:59.120000Z";
        await runnerEnded(task.id, "SUCCEEDED", {
            action: "PHYSICAL_RESTORE",
            status: "COMPLETED",
            runId: restore.id,
            artifactId,
            durationMs: 4_000,
            recoveredLsn: "0/3000028",
            stoppedLsn: "0/3000028",
            recoveredAt,
            completeUntil: "2026-12-09T16:50:20.5Z",
            completedAt: new Date().toISOString(),
        });
        await volumeRestoreService.reconcile(restore.id);
        expect(await restoreRun(restore.id)).toMatchObject({
            status: "COMPLETED",
            volumePhase: "SWAPPED",
            recoveredLsn: "0/3000028",
            stoppedLsn: "0/3000028",
            recoveredAt: new Date(recoveredAt),
            completeUntil: new Date("2026-12-09T16:50:20.500Z"),
            durationMs: 4_000,
        });
        expect((await volumeOf(volume.id)).handle).toBe(restore.replacementHandle);
        expect(mocks.stopAll).toHaveBeenCalledTimes(stops);
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeRestore", expect.any(Date));
        // Its latest data is what an earlier restore left of it: empty, with its Undo still offered.
        expect(await restoreRun(emptied.id)).toMatchObject({ databaseEmptied: true });
    });

    it("keeps the room a nearly full database's restore took, and says so in its App's events", async () => {
        const database = await continuousDatabase();
        const { organizationId, server, app, volume, artifactId } = database;
        const megabytes = 1024 ** 2;
        await db().backupArtifact.update({
            where: { id: artifactId },
            data: {
                rawSizeBytes: BigInt(volume.size * 0.875 * megabytes),
                fileBytes: BigInt(volume.size * 0.875 * megabytes),
            },
        });
        vi.mocked(backupStorageService.walBytesAfter).mockResolvedValue(volume.size * 0.5 * megabytes);
        const restore = await volumeRestoreService.startPostgres(organizationId, artifactId, app.id, {
            mode: "LATEST",
        });
        const imageSize = Math.ceil(volume.size * 1.5 * 1.05 + 256);
        expect(await volumeRestoreService.workFor(server.id)).toMatchObject([
            { kind: "volume.create", payload: { sizeBytes: imageSize * megabytes } },
        ]);
        await volumeRestoreService.recordImage(server.id, restore.replacementHandle as string, "volume.create", {
            state: "SUCCEEDED",
            error: null,
        });
        const { task } = await savedAndRestoring({ serverId: server.id, app, volume, artifactId, restore });

        await runnerEnded(task.id, "SUCCEEDED", {
            action: "PHYSICAL_RESTORE",
            status: "COMPLETED",
            runId: restore.id,
            artifactId,
            durationMs: 4_000,
            recoveredLsn: "0/3000028",
            completedAt: new Date().toISOString(),
        });
        await volumeRestoreService.reconcile(restore.id);

        expect(await volumeOf(volume.id)).toMatchObject({
            handle: restore.replacementHandle,
            size: volume.size,
            imageSize,
        });
        expect(await db().appEvent.findFirstOrThrow({ where: { appId: app.id } })).toMatchObject({
            reason: "VOLUME_ENLARGED",
            message: expect.stringMatching(/takes \S+ GB instead of \S+ GB: its restore needs the room/),
        });
        // The image it replaced gives back what it took, not what the new one takes.
        const replaced = await db().volumeDeletion.findUniqueOrThrow({ where: { handle: volume.handle } });
        expect(replaced.sizeBytes).toBe(BigInt(volume.size * megabytes));
    });

    it("stops nothing when the archive does not reach what the restore asks for", async () => {
        const { organizationId, app, artifactId } = await continuousDatabase();
        mocks.reaches.mockRejectedValue(
            new ServiceException("The latest time this Backup restores to now is earlier."),
        );

        await expect(
            volumeRestoreService.startPostgres(organizationId, artifactId, app.id, { mode: "LATEST" }),
        ).rejects.toThrow("The latest time this Backup restores to now");

        expect(mocks.reaches).toHaveBeenCalledWith(
            organizationId,
            artifactId,
            expect.objectContaining({ recoveryMode: "LATEST" }),
        );
        expect(await db().restoreRun.count()).toBe(0);
        expect(mocks.stopAll).not.toHaveBeenCalled();
    });

    it("never stops a database for its latest data from a Backup of an older WAL generation", async () => {
        const { organizationId, app, policyId, artifactId } = await continuousDatabase();
        vi.mocked(postgresPhysicalRestoreService.assertArchiveReaches).mockRestore();
        const reached = new Date("2026-12-09T16:49:59.120Z");
        vi.spyOn(backupStorageService, "archiveEnd").mockResolvedValue({ at: reached, confirmedAt: new Date() });
        // Its data was restored since, so its stream archives the next generation.
        await db().backupPolicy.update({ where: { id: policyId }, data: { walGeneration: 2 } });

        await expect(
            volumeRestoreService.startPostgres(organizationId, artifactId, app.id, { mode: "LATEST" }),
        ).rejects.toThrow("so it can't restore the latest data. Restore to a specific time up to");

        expect(await db().restoreRun.count()).toBe(0);
        expect(mocks.stopAll).not.toHaveBeenCalled();
        expect(await db().replica.count({ where: { appId: app.id, desiredState: "RUN" } })).toBe(1);
    });

    it("stops nothing when the Volume's Server has no room to save it first", async () => {
        const { organizationId, server, app, artifactId } = await continuousDatabase();
        const start = () => volumeRestoreService.startPostgres(organizationId, artifactId, app.id, { mode: "LATEST" });
        await serverStorageService.recordReport(server.id, report(1.5 * GIB));
        await expect(start()).rejects.toThrow("Only 1.5 GB of its Server's 10 GB of Volume space is free");
        expect(await db().restoreRun.count()).toBe(0);

        // Another Volume took the room while the new image was made.
        await serverStorageService.recordReport(server.id, report());
        const restore = await start();
        await serverStorageService.recordReport(server.id, report(1.5 * GIB));
        await volumeRestoreService.recordImage(server.id, restore.replacementHandle as string, "volume.create", {
            state: "SUCCEEDED",
            error: null,
        });

        expect(await restoreRun(restore.id)).toMatchObject({
            status: "FAILED",
            errorCode: "VOLUME_SNAPSHOT_FAILED",
            errorMessage: expect.stringMatching(/saving the Volume first needs 20%.*Nothing was changed\./),
            appIds: [],
        });
        expect(mocks.stopAll).not.toHaveBeenCalled();
    });

    it.each([
        ["its last WAL never reached the archive", "WAL_NOT_ARCHIVED", "didn't reach its Backups"],
        ["the restored data doesn't fit in its Volume", "DISK_FULL", "didn't fit in its Volume. Nothing was changed."],
    ])("changes nothing and starts the database again when %s", async (_, errorCode, message) => {
        const restored = await restoringToLatest();
        const { app, volume, restore } = restored;
        const { task } = await savedAndRestoring(restored);

        await runnerEnded(task.id, "FAILED", { status: "FAILED", errorCode });
        await volumeRestoreService.reconcile(restore.id);

        expect(await restoreRun(restore.id)).toMatchObject({
            status: "FAILED",
            errorCode,
            errorMessage: expect.stringContaining(message),
            appsStartedAt: expect.any(Date),
        });
        expect((await volumeOf(volume.id)).handle).toBe(volume.handle);
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeRestore", expect.any(Date));
    });
});

import { createGenerationTwoCompute } from "@/__tests__/agent-identity-test.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import volumeWorkService from "@/server/backups/volume-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import { imageBytes, type StorageReport } from "@/server/runtime/volume.utils";
import volumeSnapshotService from "@/server/runtime/volume-snapshot.service";

const GIB = 1024 * 1024 * 1024;

/** A storage report of a 10 GB volume filesystem with this much free. */
function report(freeBytes: number): StorageReport {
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
 * Volume snapshots on the control plane: their rows, the Agent's work they make, and the rules that keep
 * a Server's volume filesystem from filling: at most 10 per Volume, and the oldest restore point deleted below 10% free.
 */
describe("Volume snapshots", () => {
    const context = createPrismaTestContext("volume-snapshots");
    const db = () => context.getDataAccess().client;

    async function volume() {
        const { compute, organization } = await createGenerationTwoCompute("volume-snapshots");
        const server = await db().computeNode.create({
            data: {
                computeId: compute.id,
                name: "server-1",
                status: "ACTIVE",
                generation: 2,
                identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                sealingPublicKey: `age1${crypto.randomUUID()}`,
                roles: ["general"],
            },
        });
        const { project, environment } = await createTestProjectAndEnvironment(
            "volume-snapshots",
            organization.id,
            compute.id,
        );
        const app = await db().app.create({
            data: { name: "notes", projectId: project.id, environmentId: environment.id },
        });
        const made = await db().appVolume.create({
            data: { appId: app.id, containerMountPath: "/data", size: 1024, serverId: server.id, state: "READY" },
        });
        return { organizationId: organization.id, serverId: server.id, volume: made };
    }

    /** The Agent answers a snapshot it was asked for. */
    async function taken(serverId: string, snapshot: string, volume: string) {
        await volumeWorkService.recordResult(
            serverId,
            { kind: "volume.snapshot", payload: { volume, snapshot } },
            { state: "SUCCEEDED", error: null, data: { sizeBytes: GIB, blockedMicroseconds: 900 } },
        );
    }

    it("takes a restore point on the Volume's Server, lists it once taken, and deletes it when asked", async () => {
        const { organizationId, serverId, volume: made } = await volume();

        const point = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT", { label: "Before import" });

        expect(await volumeSnapshotService.workFor(serverId)).toEqual([
            {
                kind: "volume.snapshot",
                source: `snapshot:${point.name}`,
                payload: { volume: made.handle, snapshot: point.name },
            },
        ]);
        await taken(serverId, point.name, made.handle);
        expect(await db().volumeSnapshot.findUniqueOrThrow({ where: { id: point.id } })).toMatchObject({
            state: "READY",
            sizeBytes: BigInt(GIB),
            blockedMicroseconds: 900,
        });
        expect(await volumeSnapshotService.workFor(serverId)).toEqual([]);
        expect(await volumeSnapshotService.listForVolume(organizationId, made.id)).toEqual([
            expect.objectContaining({ id: point.id, label: "Before import", kind: "RESTORE_POINT" }),
        ]);
        // Another Organization finds nothing.
        expect(await volumeSnapshotService.listForVolume("elsewhere", made.id)).toEqual([]);
        await expect(volumeSnapshotService.remove("elsewhere", point.id)).rejects.toThrow("Restore point not found.");

        await volumeSnapshotService.remove(organizationId, point.id);

        expect(await volumeSnapshotService.listForVolume(organizationId, made.id)).toEqual([]);
        const [deletion] = await volumeSnapshotService.workFor(serverId);
        expect(deletion).toEqual({
            kind: "volume.snapshotDelete",
            source: `snapshot-delete:${point.name}`,
            payload: { snapshot: point.name },
        });
        await volumeWorkService.recordResult(serverId, deletion as NonNullable<typeof deletion>, {
            state: "SUCCEEDED",
            error: null,
        });
        expect(await db().volumeSnapshot.count()).toBe(0);
    });

    it("keeps at most 10 snapshots of a Volume: a restore point is refused, a Backup's snapshot replaces the oldest", async () => {
        const { serverId, volume: made } = await volume();
        const points = [];
        for (let index = 0; index < 10; index++)
            points.push(await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT"));

        await expect(volumeSnapshotService.take(db(), made.id, "RESTORE_POINT")).rejects.toThrow(
            "This Volume already keeps 10 snapshots",
        );

        const backup = await volumeSnapshotService.take(db(), made.id, "BACKUP_SOURCE");
        expect(await db().volumeSnapshot.findUniqueOrThrow({ where: { id: points[0]?.id } })).toMatchObject({
            state: "DELETING",
        });
        expect(await db().volumeSnapshot.count({ where: { volumeId: made.id, state: { not: "DELETING" } } })).toBe(10);
        const work = await volumeSnapshotService.workFor(serverId);
        expect(work.filter(({ kind }) => kind === "volume.snapshotDelete")).toEqual([
            expect.objectContaining({ payload: { snapshot: points[0]?.name } }),
        ]);
        expect(work.some(({ payload }) => "volume" in payload && payload.snapshot === backup.name)).toBe(true);
    });

    /** The Agent stopped while it took the snapshot, so whether its image exists on the Server is not known. */
    async function interrupted(serverId: string, snapshot: string, volume: string) {
        await volumeWorkService.recordResult(
            serverId,
            { kind: "volume.snapshot", payload: { volume, snapshot } },
            { state: "FAILED", error: "The Agent stopped while it ran this item, so it did not run it again." },
        );
    }

    /** The Agent answers each deletion of a snapshot it was asked for. */
    async function deletedOnServer(serverId: string) {
        const deletions = (await volumeSnapshotService.workFor(serverId)).filter(
            ({ kind }) => kind === "volume.snapshotDelete",
        );
        for (const deletion of deletions)
            await volumeWorkService.recordResult(serverId, deletion, { state: "SUCCEEDED", error: null });
        return deletions.map(({ payload }) => payload.snapshot);
    }

    it("never counts a failed restore point against the 10, and deletes whatever it left on the Server", async () => {
        const { organizationId, serverId, volume: made } = await volume();
        const kept = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
        await taken(serverId, kept.name, made.handle);
        const failures = [];
        for (let index = 0; index < 9; index++) {
            const point = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
            await interrupted(serverId, point.name, made.handle);
            failures.push(point);
        }

        const next = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");

        expect((await deletedOnServer(serverId)).sort()).toEqual(failures.map(({ name }) => name).sort());
        expect(await deletedOnServer(serverId)).toEqual([]);
        // The latest failure stays listed with its reason; the Server holds nothing of it.
        expect(
            (await volumeSnapshotService.listForVolume(organizationId, made.id)).map(({ id, state }) => ({
                id,
                state,
            })),
        ).toEqual([
            { id: next.id, state: "PENDING" },
            { id: failures[8]?.id, state: "FAILED" },
            { id: kept.id, state: "READY" },
        ]);
    });

    it("lists a failed restore point until a later one is saved or someone deletes it", async () => {
        const { organizationId, serverId, volume: made } = await volume();
        const failed = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
        await interrupted(serverId, failed.name, made.handle);
        await deletedOnServer(serverId);
        const later = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
        await taken(serverId, later.name, made.handle);

        expect((await volumeSnapshotService.listForVolume(organizationId, made.id)).map(({ id }) => id)).toEqual([
            later.id,
        ]);

        const again = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
        await interrupted(serverId, again.name, made.handle);
        await deletedOnServer(serverId);
        await volumeSnapshotService.remove(organizationId, again.id);

        // The Server already deleted what it left, so it goes without asking the Server again.
        expect(await volumeSnapshotService.workFor(serverId)).toEqual([]);
        expect((await volumeSnapshotService.listForVolume(organizationId, made.id)).map(({ id }) => id)).toEqual([
            later.id,
        ]);
    });

    it("deletes a failed snapshot a restore saved first, on the Server and in the list", async () => {
        const { organizationId, serverId, volume: made } = await volume();
        const saved = await volumeSnapshotService.take(db(), made.id, "PRE_RESTORE");
        await interrupted(serverId, saved.name, made.handle);

        expect(await deletedOnServer(serverId)).toEqual([saved.name]);
        expect(await volumeSnapshotService.listForVolume(organizationId, made.id)).toEqual([]);
        expect(await db().volumeSnapshot.count()).toBe(0);
    });

    it("refuses a snapshot of a Volume not made on a Server yet", async () => {
        const { volume: made } = await volume();
        await db().appVolume.update({ where: { id: made.id }, data: { state: "CREATING" } });

        await expect(volumeSnapshotService.take(db(), made.id, "RESTORE_POINT")).rejects.toThrow(
            "has not been made on a Server yet",
        );
    });

    it("deletes the Server's oldest restore point while less than 10% of its volume filesystem is free", async () => {
        const { serverId, volume: made } = await volume();
        const older = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
        await taken(serverId, older.name, made.handle);
        const newer = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
        await taken(serverId, newer.name, made.handle);

        await serverStorageService.recordReport(serverId, report(2 * GIB));
        expect(await db().volumeSnapshot.count({ where: { state: "DELETING" } })).toBe(0);

        await serverStorageService.recordReport(serverId, report(GIB / 2));
        expect(await db().volumeSnapshot.findUniqueOrThrow({ where: { id: older.id } })).toMatchObject({
            state: "DELETING",
        });
        expect(await db().volumeSnapshot.findUniqueOrThrow({ where: { id: newer.id } })).toMatchObject({
            state: "READY",
        });
    });

    it("deletes a Backup's snapshot once its run ended, and a Volume's snapshots once the Volume is gone", async () => {
        const { serverId, volume: made } = await volume();
        const policy = await db().backupPolicy.create({
            data: {
                organizationId: (await db().compute.findFirstOrThrow()).organizationId,
                computeId: (await db().compute.findFirstOrThrow()).id,
                volumeId: made.id,
                appId: made.appId,
                storageConnectionId: (
                    await db().objectStorageConnection.create({
                        data: {
                            organizationId: (await db().compute.findFirstOrThrow()).organizationId,
                            name: "Bucket",
                            bucketName: "backups",
                            endpoint: "https://s3.example.test",
                            region: "eu",
                            encryptedAccessKeyId: "key",
                            encryptedSecretKey: "secret",
                        },
                    })
                ).id,
                name: "Volume",
                kind: "VOLUME",
                schedule: "30 3 * * *",
                encryptedRecoveryKey: "recovery-key",
            },
        });
        const run = await db().backupRun.create({
            // Its task runs: the snapshot taken starts nothing more.
            data: {
                organizationId: policy.organizationId,
                computeId: policy.computeId,
                policyId: policy.id,
                status: "RUNNING",
            },
        });
        const source = await volumeSnapshotService.take(db(), made.id, "BACKUP_SOURCE", { backupRunId: run.id });
        await taken(serverId, source.name, made.handle);
        const point = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
        await taken(serverId, point.name, made.handle);
        expect(await volumeSnapshotService.workFor(serverId)).toEqual([]);

        // A Backup still reading its snapshot ends, also when its Volume is deleted meanwhile.
        await db().appVolume.delete({ where: { id: made.id } });
        expect((await volumeSnapshotService.workFor(serverId)).map(({ payload }) => payload)).toEqual([
            { snapshot: point.name },
        ]);

        await db().backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED" } });
        expect((await volumeSnapshotService.workFor(serverId)).map(({ payload }) => payload)).toEqual([
            { snapshot: source.name },
            { snapshot: point.name },
        ]);
    });

    it("keeps the copy a PostgreSQL upgrade saved for 7 days, and while an upgrade reads it, never reclaiming it", async () => {
        const { serverId, volume: made } = await volume();
        const saved = await volumeSnapshotService.take(db(), made.id, "PRE_UPGRADE");
        await taken(serverId, saved.name, made.handle);
        const upgrade = await db().postgresUpgrade.create({
            data: {
                appId: made.appId,
                volumeId: made.id,
                kind: "UPGRADE",
                fromMajor: 18,
                toMajor: 19,
                phase: "CLONING",
                snapshotId: saved.id,
                activeAppId: made.appId,
                replacementHandle: crypto.randomUUID(),
            },
        });
        // Below 10% free, only restore points go.
        await serverStorageService.recordReport(serverId, report(GIB / 2));
        expect(await volumeSnapshotService.workFor(serverId)).toEqual([]);

        // Past its 7 days, it stays while the upgrade still reads it, then goes.
        await db().volumeSnapshot.update({
            where: { id: saved.id },
            data: { createdAt: new Date(Date.now() - 8 * 24 * 3_600_000) },
        });
        expect(await volumeSnapshotService.workFor(serverId)).toEqual([]);
        await db().postgresUpgrade.update({
            where: { id: upgrade.id },
            data: { status: "COMPLETED", phase: "SWAPPED", activeAppId: null, finishedAt: new Date() },
        });
        expect((await volumeSnapshotService.workFor(serverId)).map(({ payload }) => payload)).toEqual([
            { snapshot: saved.name },
        ]);
    });

    it("reclaims the copy saved before a restore only once that restore stopped reading it", async () => {
        const { organizationId, serverId, volume: made } = await volume();
        const saved = await volumeSnapshotService.take(db(), made.id, "PRE_RESTORE");
        await taken(serverId, saved.name, made.handle);
        const { id: computeId } = await db().compute.findFirstOrThrow({ where: { organizationId } });
        const restore = await db().restoreRun.create({
            data: {
                organizationId,
                computeId,
                status: "RUNNING",
                volumePhase: "RESTORING",
                recoveryMode: "LATEST",
                targetVolumeId: made.id,
                preRestoreSnapshotId: saved.id,
            },
        });

        await serverStorageService.recordReport(serverId, report(GIB / 2));
        expect(await volumeSnapshotService.workFor(serverId)).toEqual([]);

        await db().restoreRun.update({ where: { id: restore.id }, data: { status: "FAILED" } });
        await serverStorageService.recordReport(serverId, report(GIB / 2));
        expect((await volumeSnapshotService.workFor(serverId)).map(({ payload }) => payload)).toEqual([
            { snapshot: saved.name },
        ]);
    });

    describe("a restore from a restore point, stopped before its swap", () => {
        /** A restore of the Volume to a restore point it took, cloning the point into a new image on its Server. */
        async function restoring() {
            const { organizationId, serverId, volume: made } = await volume();
            const point = await volumeSnapshotService.take(db(), made.id, "RESTORE_POINT");
            await taken(serverId, point.name, made.handle);
            const restore = await volumeRestoreService.restoreSnapshot(organizationId, point.id);
            expect(restore).toMatchObject({ status: "RUNNING", volumePhase: "CLONING" });
            return { organizationId, serverId, made, restore };
        }

        /** The restore ended before its swap: the Volume keeps its image, and the new one is deleted on its Server. */
        async function expectNothingChanged(made: { id: string; handle: string }, handle: string, serverId: string) {
            expect((await db().appVolume.findUniqueOrThrow({ where: { id: made.id } })).handle).toBe(made.handle);
            expect(await db().volumeDeletion.findUnique({ where: { handle } })).toMatchObject({
                serverId,
                sizeBytes: BigInt(imageBytes(1024)),
            });
        }

        it("stops when the person stops it, and a stopped restore cannot be stopped again", async () => {
            const { organizationId, serverId, made, restore } = await restoring();

            await volumeRestoreService.cancel(organizationId, restore.id);

            expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } })).toMatchObject({
                status: "CANCELLED",
                activeTargetKey: null,
                errorCode: "CANCELLED_BY_USER",
                finishedAt: expect.any(Date),
            });
            await expectNothingChanged(made, restore.replacementHandle as string, serverId);
            await expect(volumeRestoreService.cancel(organizationId, restore.id)).rejects.toThrow(
                "This restore already ended.",
            );
        });

        it("fails when the Server could not clone the restore point, naming its reason", async () => {
            const { serverId, made, restore } = await restoring();

            await volumeRestoreService.recordImage(serverId, restore.replacementHandle as string, "volume.clone", {
                state: "FAILED",
                error: "no space left on device",
            });

            const failed = await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } });
            expect(failed).toMatchObject({ status: "FAILED", errorCode: "VOLUME_IMAGE_FAILED" });
            expect(failed.errorMessage).toContain("no space left on device");
            await expectNothingChanged(made, restore.replacementHandle as string, serverId);
        });
    });
});

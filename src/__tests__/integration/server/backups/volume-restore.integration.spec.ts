const mocks = vi.hoisted(() => ({ redeploy: vi.fn(), stopAll: vi.fn() }));
// Starting the Apps again deploys them, which these specs only count.
vi.mock("@/server/deployments/redeploy-as-last-ran.utils", () => ({ redeployAsLastRan: mocks.redeploy }));

import { startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import volumeWorkService from "@/server/backups/volume-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import rolloutService from "@/server/runtime/rollout.service";
import volumeService from "@/server/runtime/volume.service";
import { imageBytes, type StorageReport } from "@/server/runtime/volume.utils";
import volumeSnapshotService from "@/server/runtime/volume-snapshot.service";

const GIB = 1024 * 1024 * 1024;

/** A storage report of an empty volume filesystem of 10 GiB. */
function report(): StorageReport {
    return {
        collectedAt: new Date().toISOString(),
        filesystem: {
            kind: "loop",
            device: "/dev/loop0",
            sizeBytes: 10 * GIB,
            usedBytes: 0,
            freeBytes: 10 * GIB,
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
        mocks.redeploy.mockResolvedValue(true);
        vi.spyOn(rolloutService, "stopAll").mockImplementation(mocks.stopAll);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        mocks.redeploy.mockReset();
        mocks.stopAll.mockReset();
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
});

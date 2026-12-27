const mocks = vi.hoisted(() => ({
    findRestore: vi.fn(),
    recordGrowth: vi.fn(),
    volumeWorkFor: vi.fn(),
    recordVolume: vi.fn(),
    restoreWorkFor: vi.fn(),
    recordImage: vi.fn(),
    reconcileRestore: vi.fn(),
    snapshotWorkFor: vi.fn(),
    recordSnapshot: vi.fn(),
    snapshotTaken: vi.fn(),
    upgradeWorkFor: vi.fn(),
    isUpgradeClone: vi.fn(),
    recordUpgradeClone: vi.fn(),
    reconcileUpgrade: vi.fn(),
    copyWorkFor: vi.fn(),
    recordCopy: vi.fn(),
    goOnWithMove: vi.fn(async () => undefined),
    findVolume: vi.fn(),
    backUpVolume: vi.fn(),
    returnWorkFor: vi.fn(),
    recordReturn: vi.fn(),
    recordDeleted: vi.fn(),
    testRestoreWorkFor: vi.fn(),
    isTestRestoreImage: vi.fn(),
    recordTestRestoreImage: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: { client: { restoreRun: { findUnique: mocks.findRestore }, appVolume: { findFirst: mocks.findVolume } } },
}));
vi.mock("./backup-policy.service", () => ({ default: { backUpVolumeByDefault: mocks.backUpVolume } }));
vi.mock("../runtime/volume.service", () => ({
    default: { workFor: mocks.volumeWorkFor, recordResult: mocks.recordVolume },
}));
vi.mock("../runtime/volume-snapshot.service", () => ({
    default: { workFor: mocks.snapshotWorkFor, recordResult: mocks.recordSnapshot },
}));
vi.mock("../runtime/volume-move.service", () => ({ default: { reconcile: mocks.goOnWithMove } }));
vi.mock("../runtime/volume-move-copy.service", () => ({
    default: { workFor: mocks.copyWorkFor, record: mocks.recordCopy },
}));
vi.mock("../runtime/volume-relocation.service", () => ({
    default: { workFor: mocks.returnWorkFor, recordReturn: mocks.recordReturn, recordDeleted: mocks.recordDeleted },
}));
vi.mock("./volume-restore.service", () => ({
    default: { workFor: mocks.restoreWorkFor, recordImage: mocks.recordImage, reconcile: mocks.reconcileRestore },
}));
vi.mock("./database-restore-run.service", () => ({ default: { recordGrowth: mocks.recordGrowth } }));
vi.mock("./volume-backup.service", () => ({ default: { snapshotTaken: mocks.snapshotTaken } }));
vi.mock("./backup-verification.service", () => ({
    default: {
        workFor: mocks.testRestoreWorkFor,
        isImage: mocks.isTestRestoreImage,
        recordImage: mocks.recordTestRestoreImage,
    },
}));
vi.mock("../apps/database-upgrade.service", () => ({
    default: {
        workFor: mocks.upgradeWorkFor,
        isClone: mocks.isUpgradeClone,
        recordClone: mocks.recordUpgradeClone,
        reconcile: mocks.reconcileUpgrade,
    },
}));

import { nodeWorkSignal } from "../signals/node-work.signal";
import volumeWorkService from "./volume-work.service";

const succeeded = { state: "SUCCEEDED", error: null };

describe("a Server's volume work", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findRestore.mockResolvedValue(null);
        mocks.recordGrowth.mockResolvedValue(false);
        mocks.upgradeWorkFor.mockResolvedValue([]);
        mocks.isUpgradeClone.mockResolvedValue(false);
        mocks.copyWorkFor.mockResolvedValue([]);
        mocks.findVolume.mockResolvedValue(null);
        mocks.backUpVolume.mockResolvedValue(undefined);
        mocks.returnWorkFor.mockResolvedValue([]);
        mocks.testRestoreWorkFor.mockResolvedValue([]);
        mocks.isTestRestoreImage.mockResolvedValue(false);
    });

    it("leaves a Volume that grows for a restore to the restore, and any other resize to the Volume", async () => {
        const work = { kind: "volume.resize", payload: { volume: "h1", sizeBytes: 1 } } as const;
        mocks.recordGrowth.mockResolvedValueOnce(true);
        await volumeWorkService.recordResult("server-1", work, succeeded);
        expect(mocks.recordGrowth).toHaveBeenCalledWith("server-1", work.payload, succeeded);
        expect(mocks.recordVolume).not.toHaveBeenCalled();

        await volumeWorkService.recordResult("server-1", work, succeeded);
        expect(mocks.recordVolume).toHaveBeenCalledWith("server-1", work, succeeded);
    });

    it("sends new images and snapshots before the images it deletes or quarantines", async () => {
        mocks.volumeWorkFor.mockResolvedValue([
            { kind: "volume.delete", source: "delete:h0", payload: { volume: "h0" } },
            { kind: "volume.create", source: "create:h1", payload: { volume: "h1", sizeBytes: 1 } },
            { kind: "volume.quarantine", source: "quarantine:h9", payload: { volume: "h9" } },
        ]);
        mocks.restoreWorkFor.mockResolvedValue([
            { kind: "volume.clone", source: "clone:h2", payload: { volume: "h2", snapshot: "h1.s-1", sizeBytes: 1 } },
        ]);
        mocks.upgradeWorkFor.mockResolvedValue([
            {
                kind: "volume.clone",
                source: "upgrade-clone:h3",
                payload: { volume: "h3", snapshot: "h1.s-0", sizeBytes: 1 },
            },
        ]);
        mocks.snapshotWorkFor.mockResolvedValue([
            { kind: "volume.snapshot", source: "snapshot:h1.s-2", payload: { volume: "h1", snapshot: "h1.s-2" } },
        ]);
        mocks.copyWorkFor.mockResolvedValue([{ kind: "volumes.copy", source: "move-send:copy-1", payload: {} }]);
        mocks.testRestoreWorkFor.mockResolvedValue([
            { kind: "volume.create", source: "create:h5", payload: { volume: "h5", sizeBytes: 1 } },
        ]);
        mocks.returnWorkFor.mockResolvedValue([
            { kind: "volume.return", source: "return:h8", payload: { volume: "h8" } },
        ]);

        const work = await volumeWorkService.workFor("server-1");

        expect(mocks.testRestoreWorkFor).toHaveBeenCalledWith("server-1");
        expect(work.map(({ source }) => source)).toEqual([
            "create:h1",
            "clone:h2",
            "create:h5",
            "upgrade-clone:h3",
            "snapshot:h1.s-2",
            "move-send:copy-1",
            "return:h8",
            "delete:h0",
            "quarantine:h9",
        ]);
    });

    it("sends a Server what its storage report lets go, whichever flow waited for it", async () => {
        mocks.volumeWorkFor.mockResolvedValue([]);
        mocks.restoreWorkFor.mockResolvedValue([]);
        mocks.snapshotWorkFor.mockResolvedValue([]);

        await volumeWorkService.reconcile("server-1");
        expect(nodeWorkSignal.publish).not.toHaveBeenCalled();

        mocks.testRestoreWorkFor.mockResolvedValue([
            { kind: "volume.create", source: "create:h5", payload: { volume: "h5", sizeBytes: 1 } },
        ]);
        await volumeWorkService.reconcile("server-1");
        expect(nodeWorkSignal.publish).toHaveBeenCalledExactlyOnceWith({ nodeId: "server-1" });
    });

    it("tells the move a copy's end", async () => {
        const work = { kind: "volumes.copy", payload: { volume: "h1", direction: "send" } };

        mocks.recordCopy.mockResolvedValueOnce("move-1");

        await volumeWorkService.recordResult("server-1", work, succeeded);

        expect(mocks.recordCopy).toHaveBeenCalledWith("server-1", work, succeeded);
        expect(mocks.goOnWithMove).toHaveBeenCalledExactlyOnceWith("move-1");
        // One of a stage the move left.
        mocks.recordCopy.mockResolvedValueOnce(null);
        await volumeWorkService.recordResult("server-1", work, succeeded);
        expect(mocks.goOnWithMove).toHaveBeenCalledOnce();
        expect(mocks.recordVolume).not.toHaveBeenCalled();
    });

    it("tells a Server loss's recovery a copy's return and deletion", async () => {
        const data = { found: true, sizeBytes: 1, sha256: "c".repeat(64) };
        await volumeWorkService.recordResult(
            "server-1",
            { kind: "volume.return", payload: { volume: "h8" } },
            { ...succeeded, data },
        );
        expect(mocks.recordReturn).toHaveBeenCalledWith("server-1", "h8", { ...succeeded, data });

        await volumeWorkService.recordResult(
            "server-1",
            { kind: "volume.delete", payload: { volume: "h8" } },
            succeeded,
        );
        expect(mocks.recordDeleted).toHaveBeenCalledWith("server-1", "h8");
        expect(mocks.recordVolume).toHaveBeenCalledOnce();
    });

    it("tells the Volume Backup, the restores and the upgrades waiting for a snapshot that it was taken", async () => {
        mocks.recordSnapshot.mockResolvedValue({
            backupRunId: "run-1",
            restoreIds: ["restore-1", "restore-2"],
            upgradeIds: ["upgrade-1"],
        });
        const work = { kind: "volume.snapshot", payload: { volume: "h1", snapshot: "h1.s-1" } };

        await volumeWorkService.recordResult("server-1", work, succeeded);

        expect(mocks.recordSnapshot).toHaveBeenCalledWith("server-1", work, { ...succeeded, data: null });
        expect(mocks.snapshotTaken).toHaveBeenCalledWith("run-1");
        expect(mocks.reconcileRestore.mock.calls).toEqual([["restore-1"], ["restore-2"]]);
        expect(mocks.reconcileUpgrade).toHaveBeenCalledExactlyOnceWith("upgrade-1");
        expect(mocks.recordVolume).not.toHaveBeenCalled();
    });

    it("tells no one of a snapshot nobody waits for, nor of a deleted one", async () => {
        mocks.recordSnapshot.mockResolvedValue(null);

        await volumeWorkService.recordResult(
            "server-1",
            { kind: "volume.snapshotDelete", payload: { snapshot: "h1.s-1" } },
            succeeded,
        );

        expect(mocks.snapshotTaken).not.toHaveBeenCalled();
        expect(mocks.reconcileRestore).not.toHaveBeenCalled();
    });

    it("gives a restore's new image to the restore, and a Volume's own image to the Volume", async () => {
        mocks.findRestore.mockImplementation(async ({ where }) =>
            where.replacementHandle === "h2" ? { id: "restore-1" } : null,
        );

        await volumeWorkService.recordResult(
            "server-1",
            { kind: "volume.create", payload: { volume: "h2", sizeBytes: 1 } },
            succeeded,
        );
        await volumeWorkService.recordResult(
            "server-1",
            { kind: "volume.clone", payload: { volume: "h3", snapshot: "h1.s-1", sizeBytes: 1 } },
            succeeded,
        );
        const own = { kind: "volume.create", payload: { volume: "h1", sizeBytes: 1 } };
        await volumeWorkService.recordResult("server-1", own, succeeded);

        expect(mocks.recordImage.mock.calls).toEqual([
            ["server-1", "h2", "volume.create", succeeded],
            ["server-1", "h3", "volume.clone", succeeded],
        ]);
        expect(mocks.recordVolume).toHaveBeenCalledExactlyOnceWith("server-1", own, succeeded);
    });

    it("backs a Volume up by default once its first image is made, however the Volume was created", async () => {
        mocks.findVolume.mockResolvedValue({ id: "volume-1", app: { project: { organizationId: "org-1" } } });
        const create = { kind: "volume.create", payload: { volume: "h1", sizeBytes: 1 } };

        await volumeWorkService.recordResult("server-1", create, { state: "FAILED", error: "no room" });
        expect(mocks.backUpVolume).not.toHaveBeenCalled();

        await volumeWorkService.recordResult("server-1", create, succeeded);
        expect(mocks.findVolume).toHaveBeenCalledWith(
            expect.objectContaining({ where: { handle: "h1", serverId: "server-1" } }),
        );
        expect(mocks.backUpVolume).toHaveBeenCalledExactlyOnceWith("org-1", "volume-1");

        await volumeWorkService.recordResult(
            "server-1",
            { kind: "volume.resize", payload: { volume: "h1", sizeBytes: 2 } },
            succeeded,
        );
        expect(mocks.backUpVolume).toHaveBeenCalledOnce();
    });

    it("records the image even when its default Volume Backups cannot be made", async () => {
        mocks.findVolume.mockResolvedValue({ id: "volume-1", app: { project: { organizationId: "org-1" } } });
        mocks.backUpVolume.mockRejectedValue(new Error("no storage"));
        const create = { kind: "volume.create", payload: { volume: "h1", sizeBytes: 1 } };

        await expect(volumeWorkService.recordResult("server-1", create, succeeded)).resolves.toBeUndefined();
        expect(mocks.recordVolume).toHaveBeenCalledExactlyOnceWith("server-1", create, succeeded);
    });

    it("gives a Test restore's throwaway image to the Test restore, never to a restore or a Volume", async () => {
        mocks.isTestRestoreImage.mockImplementation(async (handle: string) => handle === "h5");
        const failed = { state: "FAILED", error: "no room" };

        await volumeWorkService.recordResult(
            "server-1",
            { kind: "volume.create", payload: { volume: "h5", sizeBytes: 1 } },
            failed,
        );

        expect(mocks.recordTestRestoreImage).toHaveBeenCalledExactlyOnceWith("server-1", "h5", failed);
        expect(mocks.recordImage).not.toHaveBeenCalled();
        expect(mocks.recordVolume).not.toHaveBeenCalled();
    });

    it("gives a PostgreSQL upgrade's clone to the upgrade", async () => {
        mocks.isUpgradeClone.mockImplementation(async (handle: string) => handle === "h4");
        const failed = { state: "FAILED", error: "no room" };

        await volumeWorkService.recordResult(
            "server-1",
            { kind: "volume.clone", payload: { volume: "h4", snapshot: "h1.s-1", sizeBytes: 1 } },
            failed,
        );

        expect(mocks.recordUpgradeClone).toHaveBeenCalledExactlyOnceWith("server-1", "h4", failed);
        expect(mocks.recordImage).not.toHaveBeenCalled();
    });
});

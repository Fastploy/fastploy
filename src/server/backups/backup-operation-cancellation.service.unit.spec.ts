const mocks = vi.hoisted(() => ({
    claimRestore: vi.fn(),
    putBack: vi.fn(),
    proceedRestore: vi.fn(),
    findBackupRun: vi.fn(),
    findRestoreRun: vi.fn(),
    findVerification: vi.fn(),
    cancelTask: vi.fn(),
    findTask: vi.fn(),
    removeRun: vi.fn(),
    updateBackupRun: vi.fn(),
    updateRestoreRun: vi.fn(),
    updateVerification: vi.fn(),
    releaseVerification: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            backupRun: { findFirst: mocks.findBackupRun, updateMany: mocks.updateBackupRun },
            task: { findUnique: mocks.findTask },
            backupVerification: { findFirst: mocks.findVerification, update: mocks.updateVerification },
            restoreRun: {
                findFirst: mocks.findRestoreRun,
                update: mocks.updateRestoreRun,
                updateMany: mocks.claimRestore,
            },
        },
    },
}));
vi.mock("../runtime/task.service", () => ({ default: { cancel: mocks.cancelTask } }));
vi.mock("./backup-storage.service", () => ({ default: { removeRun: mocks.removeRun } }));
vi.mock("./backup-live.utils", () => ({ backupRunChanged: vi.fn(), restoreRunChanged: vi.fn() }));
vi.mock("./database-restore-run.service", () => ({
    default: { putBack: mocks.putBack, proceed: mocks.proceedRestore },
}));
vi.mock("./backup-verification-lifecycle.service", () => ({ default: { release: mocks.releaseVerification } }));

import backupOperationCancellationService from "./backup-operation-cancellation.service";

describe("BackupOperationCancellationService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.claimRestore.mockResolvedValue({ count: 1 });
        mocks.proceedRestore.mockResolvedValue(undefined);
        mocks.updateBackupRun.mockResolvedValue({ count: 1 });
        mocks.cancelTask.mockResolvedValue(undefined);
        mocks.removeRun.mockResolvedValue(undefined);
        mocks.findTask.mockResolvedValue({ id: "task-restore", finishedAt: new Date(), exitCode: null, lost: false });
        mocks.findBackupRun.mockResolvedValue({
            id: "run-1",
            organizationId: "organization-1",
            policyId: "policy-1",
            policy: { storageConnectionId: "storage-1" },
            taskId: "task-1",
            status: "RUNNING",
        });
    });

    it("cancels an active Backup, stops its task and deletes what it wrote", async () => {
        await backupOperationCancellationService.cancelBackup("organization-1", "run-1");

        expect(mocks.updateBackupRun).toHaveBeenCalledWith({
            where: { id: "run-1", status: { in: ["PENDING", "RUNNING"] } },
            data: expect.objectContaining({ status: "CANCELLED", errorCode: "CANCELLED_BY_USER", activeKey: null }),
        });
        expect(mocks.updateBackupRun).toHaveBeenCalledBefore(mocks.cancelTask);
        expect(mocks.cancelTask).toHaveBeenCalledWith("task-1");
        expect(mocks.removeRun).toHaveBeenCalledWith(
            { id: "policy-1", organizationId: "organization-1", storageConnectionId: "storage-1" },
            "run-1",
        );
    });

    it("does not stop a Backup that finished first", async () => {
        mocks.updateBackupRun.mockResolvedValue({ count: 0 });

        await expect(backupOperationCancellationService.cancelBackup("organization-1", "run-1")).rejects.toThrow(
            "is finishing and can't be stopped",
        );
        expect(mocks.cancelTask).not.toHaveBeenCalled();
        expect(mocks.removeRun).not.toHaveBeenCalled();
    });

    it("keeps the cancellation when what the Backup wrote can't be deleted yet", async () => {
        mocks.removeRun.mockRejectedValue(new Error("storage unreachable"));
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => log.mockRestore());

        await expect(
            backupOperationCancellationService.cancelBackup("organization-1", "run-1"),
        ).resolves.toBeUndefined();
    });

    it("keeps a Restore stopping until its task ended", async () => {
        mocks.findRestoreRun.mockResolvedValue({
            id: "restore-1",
            organizationId: "organization-1",
            computeId: "compute-1",
            taskId: "task-restore",
            status: "RUNNING",
        });
        mocks.findTask.mockResolvedValue({ id: "task-restore", finishedAt: null });

        await backupOperationCancellationService.cancelRestore("organization-1", "restore-1");

        expect(mocks.cancelTask).toHaveBeenCalledWith("task-restore");
        expect(mocks.claimRestore).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "CANCELLING" }) }),
        );
        expect(mocks.updateRestoreRun).not.toHaveBeenCalled();
    });

    it("cancels a Restore whose task already ended", async () => {
        mocks.findRestoreRun.mockResolvedValue({
            id: "restore-1",
            organizationId: "organization-1",
            computeId: "compute-1",
            taskId: "task-restore",
            status: "RUNNING",
        });

        await backupOperationCancellationService.cancelRestore("organization-1", "restore-1");

        expect(mocks.updateRestoreRun).toHaveBeenCalledWith({
            where: { id: "restore-1", status: "CANCELLING" },
            data: expect.objectContaining({ activeTargetKey: null, status: "CANCELLED" }),
        });
    });

    it("puts the saved copy back when the Restore it stopped had emptied the database", async () => {
        mocks.findRestoreRun.mockResolvedValue({ id: "restore-1", taskId: "task-restore", status: "RUNNING" });
        mocks.findTask.mockResolvedValue({
            id: "task-restore",
            startedAt: new Date(),
            finishedAt: new Date(),
            exitCode: 137,
            lost: false,
        });

        await backupOperationCancellationService.cancelRestore("organization-1", "restore-1");

        expect(mocks.putBack).toHaveBeenCalledWith(
            expect.objectContaining({ id: "restore-1", status: "CANCELLING" }),
            "CANCELLED_BY_USER",
        );
        expect(mocks.putBack).toHaveBeenCalledBefore(mocks.proceedRestore);
        expect(mocks.updateRestoreRun).not.toHaveBeenCalled();
    });

    it("stops a restore into a new database that had loaded part of the Backup, with nothing to put back", async () => {
        mocks.findRestoreRun.mockResolvedValue({
            id: "restore-1",
            taskId: "task-restore",
            status: "RUNNING",
            intoNewDatabase: true,
        });
        mocks.findTask.mockResolvedValue({
            id: "task-restore",
            startedAt: new Date(),
            finishedAt: new Date(),
            exitCode: 137,
            lost: false,
        });

        await backupOperationCancellationService.cancelRestore("organization-1", "restore-1");

        expect(mocks.putBack).not.toHaveBeenCalled();
        expect(mocks.updateRestoreRun).toHaveBeenCalledWith({
            where: { id: "restore-1", status: "CANCELLING" },
            data: expect.objectContaining({ activeTargetKey: null, status: "CANCELLED" }),
        });
    });

    it("does not stop a Restore that puts the saved copy back", async () => {
        mocks.findRestoreRun.mockResolvedValue({
            id: "restore-1",
            taskId: "task-restore",
            status: "RUNNING",
            puttingBack: true,
        });

        await expect(backupOperationCancellationService.cancelRestore("organization-1", "restore-1")).rejects.toThrow(
            "Fastploy is putting back the data saved before this restore, which can't be stopped.",
        );
        expect(mocks.claimRestore).not.toHaveBeenCalled();
        expect(mocks.cancelTask).not.toHaveBeenCalled();
    });

    it("cancels an active Restore and releases the target lock", async () => {
        mocks.findRestoreRun.mockResolvedValue({
            id: "restore-1",
            organizationId: "organization-1",
            computeId: "compute-1",
            taskId: "task-restore",
            status: "RUNNING",
        });

        await backupOperationCancellationService.cancelRestore("organization-1", "restore-1");

        expect(mocks.updateRestoreRun).toHaveBeenCalledWith({
            where: { id: "restore-1", status: "CANCELLING" },
            data: expect.objectContaining({
                activeTargetKey: null,
                status: "CANCELLED",
                errorCode: "CANCELLED_BY_USER",
            }),
        });
    });

    it.each([
        ["stops a running safety Backup before cancelling", "RUNNING", 1],
        ["leaves a finished safety Backup alone", "COMPLETED", 0],
    ])("%s", async (_, safetyStatus, cancelledBackups) => {
        mocks.findRestoreRun.mockResolvedValue({
            id: "restore-1",
            organizationId: "organization-1",
            computeId: "compute-1",
            taskId: "task-restore",
            preRestoreBackupRunId: "run-1",
            status: "RUNNING",
        });
        mocks.findBackupRun.mockResolvedValue({
            id: "run-1",
            organizationId: "organization-1",
            policyId: "policy-1",
            policy: { storageConnectionId: "storage-1" },
            taskId: "task-1",
            status: safetyStatus,
        });

        await backupOperationCancellationService.cancelRestore("organization-1", "restore-1");

        expect(mocks.updateBackupRun).toHaveBeenCalledTimes(cancelledBackups);
        expect(mocks.cancelTask.mock.calls.map(([id]) => id)).toEqual(
            cancelledBackups ? ["task-1", "task-restore"] : ["task-restore"],
        );
        expect(mocks.updateRestoreRun).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "CANCELLED" }) }),
        );
    });

    it("cancels a preparing Restore whose safety Backup has no runner yet", async () => {
        mocks.findRestoreRun.mockResolvedValue({
            id: "restore-1",
            organizationId: "organization-1",
            computeId: "compute-1",
            preRestoreBackupRunId: "run-1",
            status: "PREPARING",
        });
        mocks.findBackupRun.mockResolvedValueOnce(null);

        await backupOperationCancellationService.cancelRestore("organization-1", "restore-1");

        expect(mocks.updateRestoreRun).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "CANCELLED" }) }),
        );
    });

    it("does not stop the runner when finishing wins the cancellation race", async () => {
        mocks.findRestoreRun.mockResolvedValue({
            id: "restore-1",
            status: "RUNNING",
            taskId: "task-restore",
        });
        mocks.claimRestore.mockResolvedValue({ count: 0 });
        await expect(backupOperationCancellationService.cancelRestore("organization-1", "restore-1")).rejects.toThrow(
            "is finishing and can't be stopped",
        );
        expect(mocks.updateRestoreRun).not.toHaveBeenCalled();
    });

    it("cancels an active verification's task and releases the artifact lock", async () => {
        mocks.findVerification.mockResolvedValue({
            id: "verification-1",
            activeKey: "artifact-1",
            taskId: "task-verify",
            status: "RUNNING",
            artifact: {
                run: {
                    organizationId: "organization-1",
                    computeId: "compute-1",
                    policy: { environmentId: "environment-1" },
                },
            },
        });

        await backupOperationCancellationService.cancelVerification("organization-1", "verification-1");

        expect(mocks.cancelTask).toHaveBeenCalledWith("task-verify");
        expect(mocks.updateVerification).toHaveBeenCalledWith({
            where: { id: "verification-1" },
            data: expect.objectContaining({ activeKey: null, status: "CANCELLED", errorCode: "CANCELLED_BY_USER" }),
        });
        expect(mocks.releaseVerification).toHaveBeenCalledWith("verification-1");
    });

    it("stops a Volume Backup's Test restore while its throwaway Volume is still being made, and lets the Volume go", async () => {
        mocks.findVerification.mockResolvedValue({
            id: "verification-2",
            taskId: null,
            volumeHandle: "throwaway-1",
            status: "PENDING",
        });

        await backupOperationCancellationService.cancelVerification("organization-1", "verification-2");

        expect(mocks.cancelTask).not.toHaveBeenCalled();
        expect(mocks.updateVerification).toHaveBeenCalledWith({
            where: { id: "verification-2" },
            data: expect.objectContaining({ status: "CANCELLED" }),
        });
        expect(mocks.releaseVerification).toHaveBeenCalledExactlyOnceWith("verification-2");
    });
});

const mocks = vi.hoisted(() => ({
    findRestore: vi.fn(),
    findRestores: vi.fn(),
    continueSafety: vi.fn(),
    failSafety: vi.fn(),
    updateManyRestore: vi.fn(),
    findRestoreUnique: vi.fn(),
    findTask: vi.fn(),
    cancelTask: vi.fn(),
    cancelRestore: vi.fn(),
    proceedNew: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            restoreRun: {
                findFirst: mocks.findRestore,
                findMany: mocks.findRestores,
                findUnique: mocks.findRestoreUnique,
                updateMany: mocks.updateManyRestore,
            },
            task: { findUnique: mocks.findTask },
        },
    },
}));
vi.mock("./backup-live.utils", () => ({ restoreRunChanged: vi.fn() }));
vi.mock("../runtime/task.service", () => ({ default: { cancel: mocks.cancelTask } }));
vi.mock("./backup-operation-cancellation.service", () => ({ default: { cancelRestore: mocks.cancelRestore } }));
vi.mock("./database-restore.service", () => ({
    default: { continueAfterSafetyBackup: mocks.continueSafety, failAfterSafetyBackup: mocks.failSafety },
}));

vi.mock("./new-database-restore.service", () => ({ default: { proceed: mocks.proceedNew } }));

import restoreRunReconcilerService from "./restore-run-reconciler.service";

describe("RestoreRunReconcilerService", () => {
    const artifactId = "f7fb0012-702b-4239-888c-3dc2dd25f36e";
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findRestore.mockReset();
        mocks.findRestores.mockResolvedValue([]);
        mocks.updateManyRestore.mockResolvedValue({ count: 1 });
    });

    const preparing = (restore: Record<string, unknown>) => {
        mocks.findRestoreUnique.mockResolvedValue({
            id: "restore-1",
            status: "PREPARING",
            organizationId: "organization-1",
            updatedAt: new Date(Date.now() - 10 * 60_000),
            taskId: null,
        });
        mocks.findRestore.mockResolvedValue({ id: "restore-1", status: "PREPARING", ...restore });
    };

    it("leaves a restore into a new database to wait for that database, however long it prepares", async () => {
        mocks.findRestoreUnique.mockResolvedValue({
            id: "restore-1",
            status: "PREPARING",
            organizationId: "organization-1",
            updatedAt: new Date(Date.now() - 10 * 60_000),
            taskId: null,
            intoNewDatabase: true,
        });
        await restoreRunReconcilerService.reconcile("restore-1");
        expect(mocks.proceedNew).toHaveBeenCalledWith("restore-1");
        expect(mocks.updateManyRestore).not.toHaveBeenCalled();
    });

    it("releases a stale preparation that never started a restore runner", async () => {
        preparing({ organizationId: "organization-1", preRestoreBackupRun: null });
        await restoreRunReconcilerService.reconcile("restore-1");
        expect(mocks.updateManyRestore).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "restore-1", status: "PREPARING", preRestoreBackupRunId: null },
                data: expect.objectContaining({
                    activeTargetKey: null,
                    status: "FAILED",
                    errorCode: "RESTORE_PREPARATION_INTERRUPTED",
                }),
            }),
        );
    });

    it("continues preparation when its safety Backup completed during process downtime", async () => {
        preparing({ preRestoreBackupRun: { id: "safety-1", status: "COMPLETED" } });
        await restoreRunReconcilerService.reconcile("restore-1");
        expect(mocks.continueSafety).toHaveBeenCalledWith("safety-1");
        expect(mocks.updateManyRestore).not.toHaveBeenCalled();
    });

    it("waits for a running safety Backup, whose own reconciler closes or continues the restore", async () => {
        preparing({ organizationId: "organization-1", preRestoreBackupRun: { id: "safety-1", status: "RUNNING" } });
        await restoreRunReconcilerService.reconcile("restore-1");
        expect(mocks.updateManyRestore).not.toHaveBeenCalled();
        expect(mocks.continueSafety).not.toHaveBeenCalled();
        expect(mocks.failSafety).not.toHaveBeenCalled();
    });

    describe("restores on tasks", () => {
        const result = {
            version: 1,
            action: "RESTORE",
            status: "COMPLETED",
            runId: "restore-1",
            artifactId,
            durationMs: 2_500,
            completedAt: "2026-07-16T00:00:00Z",
        };
        const ended = (task: Record<string, unknown>) => ({
            id: "task-1",
            createdAt: new Date(),
            finishedAt: new Date(),
            state: "SUCCEEDED",
            output: `restoring\n${JSON.stringify(result)}\n`,
            error: null,
            cancelled: false,
            timedOut: false,
            exitCode: null,
            lost: false,
            ...task,
        });
        const running = (restore: Record<string, unknown> = {}) => {
            mocks.findRestoreUnique.mockResolvedValue({
                id: "restore-1",
                status: "RUNNING",
                organizationId: "organization-1",
                updatedAt: new Date(),
                taskId: "task-1",
                ...restore,
            });
            // The worker looks again for a task to start once the last one's end is recorded.
            mocks.findRestore
                .mockResolvedValueOnce({
                    id: "restore-1",
                    artifactId,
                    preRestoreArtifactId: "safety-1",
                    status: "RUNNING",
                    taskId: "task-1",
                    attempt: 1,
                    puttingBack: false,
                    errorCode: null,
                })
                .mockResolvedValue(null);
        };
        const failedWith = (errorCode: string, errorMessage: unknown = expect.any(String)) =>
            expect(mocks.updateManyRestore).toHaveBeenCalledWith({
                where: { id: "restore-1", status: { in: ["PREPARING", "RUNNING"] } },
                data: expect.objectContaining({ status: "FAILED", activeTargetKey: null, errorCode, errorMessage }),
            });
        const putsBack = (errorCode: string, errorMessage: string) =>
            expect(mocks.updateManyRestore).toHaveBeenCalledWith({
                where: { id: "restore-1", status: "RUNNING", taskId: "task-1", attempt: 1 },
                data: {
                    status: "RUNNING",
                    puttingBack: true,
                    databaseEmptied: true,
                    taskId: null,
                    attempt: 2,
                    errorCode,
                    errorMessage,
                },
            });

        it("completes the restore from its task's result line", async () => {
            running();
            mocks.findTask.mockResolvedValue(ended({}));

            await restoreRunReconcilerService.reconcile("restore-1");

            expect(mocks.updateManyRestore).toHaveBeenCalledWith({
                where: { id: "restore-1", status: "RUNNING", taskId: "task-1", attempt: 1 },
                data: expect.objectContaining({ status: "COMPLETED", activeTargetKey: null, durationMs: 2_500 }),
            });
        });

        it("refuses a result of another restore", async () => {
            running();
            mocks.findTask.mockResolvedValue(ended({ output: JSON.stringify({ ...result, runId: "restore-2" }) }));

            await restoreRunReconcilerService.reconcile("restore-1");

            failedWith("RUNNER_RESULT_MISMATCH");
        });

        it("fails with the runner's error code, and says nothing changed when the database kept its data", async () => {
            running();
            mocks.findTask.mockResolvedValue(
                ended({
                    state: "FAILED",
                    output: JSON.stringify({ version: 1, status: "FAILED", errorCode: "RESTORE_FAILED" }),
                }),
            );

            await restoreRunReconcilerService.reconcile("restore-1");

            failedWith("RESTORE_FAILED", "The restore failed on your Compute. Nothing was changed.");
        });

        it("puts the saved copy back after a runner that was killed and said nothing", async () => {
            running();
            mocks.findTask.mockResolvedValue(ended({ state: "FAILED", output: "restoring", startedAt: new Date() }));

            await restoreRunReconcilerService.reconcile("restore-1");

            putsBack(
                "RUNNER_FAILED",
                "The restore failed on your Compute. Fastploy is putting back the data saved before the restore…",
            );
        });

        it("says the Backup couldn't be read when the runner could not open it from its storage", async () => {
            running();
            mocks.findTask.mockResolvedValue(
                ended({
                    state: "FAILED",
                    output: JSON.stringify({ version: 1, status: "FAILED", errorCode: "STORAGE_FAILED" }),
                }),
            );

            await restoreRunReconcilerService.reconcile("restore-1");

            failedWith(
                "STORAGE_FAILED",
                "Fastploy couldn't read this Backup: its files in storage are missing or damaged, or its Storage Connection can't reach them. Nothing was changed.",
            );
        });

        it("puts the saved copy back after the disk filled, and says so, not that the Backup is damaged", async () => {
            running();
            mocks.findTask.mockResolvedValue(
                ended({
                    state: "FAILED",
                    output: JSON.stringify({
                        version: 1,
                        status: "FAILED",
                        errorCode: "DISK_FULL",
                        databaseEmptied: true,
                        shortBytes: 1024,
                    }),
                }),
            );

            await restoreRunReconcilerService.reconcile("restore-1");

            putsBack(
                "DISK_FULL",
                "The database ran out of disk space during the restore. Fastploy is putting back the data saved before the restore…",
            );
        });

        it("says nothing changed when the runner image could not be pulled", async () => {
            running();
            mocks.findTask.mockResolvedValue(
                ended({ state: "FAILED", output: "", error: "The image runner@sha256:abc could not be pulled." }),
            );

            await restoreRunReconcilerService.reconcile("restore-1");

            failedWith("RUNNER_IMAGE_UNAVAILABLE", expect.stringMatching(/runner@sha256:abc.*Nothing was changed\.$/));
        });

        it("waits for a running task, and stops one past its deadline", async () => {
            running();
            mocks.findTask.mockResolvedValue(ended({ finishedAt: null }));
            await restoreRunReconcilerService.reconcile("restore-1");
            expect(mocks.updateManyRestore).not.toHaveBeenCalled();

            mocks.findTask.mockResolvedValue(
                ended({ finishedAt: null, createdAt: new Date(Date.now() - 2 * 86_400_000) }),
            );
            await restoreRunReconcilerService.reconcile("restore-1");
            failedWith("RUNNER_DEADLINE_EXCEEDED");
            expect(mocks.cancelTask).toHaveBeenCalledWith("task-1");
        });

        it("fails a restore whose task is gone only once it has been quiet a while", async () => {
            running();
            mocks.findTask.mockResolvedValue(null);
            await restoreRunReconcilerService.reconcile("restore-1");
            expect(mocks.updateManyRestore).not.toHaveBeenCalled();

            running({ updatedAt: new Date(Date.now() - 10 * 60_000) });
            await restoreRunReconcilerService.reconcile("restore-1");
            failedWith(
                "RESTORE_RUNNER_MISSING",
                "The restore stopped before it finished, so the data may be incomplete. Undo the restore to bring back the saved copy.",
            );
            expect(mocks.updateManyRestore.mock.calls[0]?.[0].data).toMatchObject({ databaseEmptied: true });
        });

        it("fails a lost restore into a new database without marking any database emptied", async () => {
            running({ intoNewDatabase: true, updatedAt: new Date(Date.now() - 10 * 60_000) });
            mocks.findTask.mockResolvedValue(null);
            await restoreRunReconcilerService.reconcile("restore-1");
            failedWith(
                "RESTORE_RUNNER_MISSING",
                "The restore stopped before it finished, so the data may be incomplete. The database the Backup came from was not changed. The new database may hold part of the Backup: restore into it again, or delete it.",
            );
            expect(mocks.updateManyRestore.mock.calls[0]?.[0].data).not.toHaveProperty("databaseEmptied");

            mocks.updateManyRestore.mockClear();
            running({ intoNewDatabase: true });
            mocks.findTask.mockResolvedValue(
                ended({ finishedAt: null, createdAt: new Date(Date.now() - 2 * 86_400_000) }),
            );
            await restoreRunReconcilerService.reconcile("restore-1");
            failedWith(
                "RUNNER_DEADLINE_EXCEEDED",
                expect.stringContaining("The database the Backup came from was not changed."),
            );
            expect(mocks.updateManyRestore.mock.calls[0]?.[0].data).not.toHaveProperty("databaseEmptied");
        });

        it("finishes stopping a cancelling restore", async () => {
            running({ status: "CANCELLING" });

            await restoreRunReconcilerService.reconcile("restore-1");

            expect(mocks.cancelRestore).toHaveBeenCalledWith("organization-1", "restore-1");
        });

        it("continues a quiet preparation whose safety Backup completed", async () => {
            running({ status: "PREPARING", updatedAt: new Date(Date.now() - 10 * 60_000) });
            mocks.findRestore.mockReset();
            mocks.findRestore.mockResolvedValue({
                id: "restore-1",
                status: "PREPARING",
                artifact: { kind: "DATABASE_LOGICAL" },
                preRestoreBackupRun: { id: "safety-1", status: "COMPLETED" },
            });

            await restoreRunReconcilerService.reconcile("restore-1");

            expect(mocks.continueSafety).toHaveBeenCalledWith("safety-1");
        });
    });
});

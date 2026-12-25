const mocks = vi.hoisted(() => ({
    artifactUpdate: vi.fn(),
    findPrevious: vi.fn(),
    transaction: vi.fn(),
    verificationUpdate: vi.fn(),
    verificationUpdateMany: vi.fn(),
    findVerificationUnique: vi.fn(),
    findTask: vi.fn(),
    cancelTask: vi.fn(),
    enforceRetention: vi.fn(),
    findPolicy: vi.fn(),
    findRestore: vi.fn(),
    place: vi.fn(),
    isBelowFree: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: mocks.transaction,
            backupArtifact: { update: mocks.artifactUpdate },
            backupPolicy: { findUnique: mocks.findPolicy },
            restoreRun: { findFirst: mocks.findRestore },
            backupVerification: {
                findFirst: mocks.findPrevious,
                findUnique: mocks.findVerificationUnique,
                update: mocks.verificationUpdate,
                updateMany: mocks.verificationUpdateMany,
            },
            task: { findUnique: mocks.findTask },
        },
    },
}));

vi.mock("../runtime/task.service", () => ({ default: { cancel: mocks.cancelTask } }));
vi.mock("../runtime/volume.service", () => ({ default: { isBelowFree: mocks.isBelowFree } }));
vi.mock("./backup-verification.service", () => ({ default: { place: mocks.place } }));
vi.mock("./backup-retention.service", () => ({ default: { enforce: mocks.enforceRetention } }));

import backupVerificationReconcilerService from "./backup-verification-reconciler.service";

const artifactId = "f7fb0012-702b-4239-888c-3dc2dd25f36e";

describe("BackupVerificationReconcilerService", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.findPrevious.mockResolvedValue(null);
        mocks.verificationUpdate.mockReturnValue(Promise.resolve({}));
        mocks.artifactUpdate.mockReturnValue(Promise.resolve({}));
        mocks.transaction.mockResolvedValue([]);
        mocks.verificationUpdateMany.mockResolvedValue({ count: 1 });
        mocks.enforceRetention.mockResolvedValue(undefined);
        mocks.findPolicy.mockResolvedValue({ appId: "app-1", volumeId: null });
        mocks.findRestore.mockResolvedValue(null);
    });

    const result = {
        version: 1,
        action: "VERIFY",
        status: "COMPLETED",
        runId: "verification-1",
        artifactId,
        durationMs: 3_500,
        restoreVerified: true,
        restoredSizeBytes: 8_192,
        schemaCount: 2,
        tableCount: 17,
        extensions: ["citext", "pgcrypto"],
        completedAt: "2026-07-15T22:00:00.000Z",
    };
    const verification = (fields: Record<string, unknown> = {}, extensions: string[] = []) => ({
        id: "verification-1",
        artifactId,
        status: "RUNNING",
        taskId: "task-1",
        volumeHandle: "throwaway-1",
        createdAt: new Date(),
        startedAt: new Date(),
        updatedAt: new Date(),
        artifact: {
            kind: "DATABASE_LOGICAL",
            completedAt: new Date("2026-07-15T21:00:00.000Z"),
            databaseExtensions: extensions,
            run: { organizationId: "organization-1", computeId: "compute-1", policyId: "policy-1" },
        },
        ...fields,
    });
    const ended = (task: Record<string, unknown> = {}) => ({
        id: "task-1",
        createdAt: new Date(),
        finishedAt: new Date(),
        state: "SUCCEEDED",
        output: `restoring\n${JSON.stringify(result)}\n`,
        error: null,
        cancelled: false,
        timedOut: false,
        ...task,
    });
    const failedWith = (errorCode: string, errorMessage: unknown = expect.any(String)) =>
        expect(mocks.verificationUpdateMany).toHaveBeenCalledWith({
            where: { id: "verification-1", volumeHandle: "throwaway-1", status: { in: ["PENDING", "RUNNING"] } },
            data: expect.objectContaining({ status: "FAILED", activeKey: null, errorCode, errorMessage }),
        });

    const endedWith = (fields: Record<string, unknown> = {}, artifact: Record<string, unknown> = {}) => {
        const row = verification(fields);
        mocks.findVerificationUnique.mockResolvedValue({ ...row, artifact: { ...row.artifact, ...artifact } });
        mocks.findTask.mockResolvedValue(ended());
        return backupVerificationReconcilerService.reconcile("verification-1");
    };

    it("records a passed Test restore and its Backup's verification in one transaction", async () => {
        await endedWith();

        expect(mocks.transaction).toHaveBeenCalledOnce();
        expect(mocks.artifactUpdate).toHaveBeenCalledWith({
            where: { id: artifactId },
            data: { lastVerifiedAt: new Date("2026-07-15T22:00:00.000Z") },
        });
    });

    it("compares with the newest restored Test restore of an older Backup of the same schedule", async () => {
        mocks.findPrevious.mockResolvedValueOnce({ tableCount: 17, restoredSizeBytes: BigInt(10_000) });

        await endedWith();

        expect(mocks.findPrevious).toHaveBeenCalledWith({
            where: {
                OR: [{ status: "COMPLETED", restoreVerified: true }, { errorCode: "SHRANK_SINCE_PREVIOUS" }],
                artifact: {
                    completedAt: { lt: new Date("2026-07-15T21:00:00.000Z") },
                    run: { policyId: "policy-1" },
                },
            },
            orderBy: [{ artifact: { completedAt: "desc" } }, { finishedAt: "desc" }],
            select: { tableCount: true, restoredSizeBytes: true },
        });
        expect(mocks.transaction).toHaveBeenCalledOnce();
    });

    it("fails a Test restore with fewer tables than the one before and keeps the Backup unverified", async () => {
        mocks.findPrevious.mockResolvedValueOnce({ tableCount: 18, restoredSizeBytes: BigInt(8_192) });

        await endedWith();

        expect(mocks.transaction).not.toHaveBeenCalled();
        expect(mocks.artifactUpdate).not.toHaveBeenCalled();
        expect(mocks.verificationUpdate).toHaveBeenCalledWith({
            where: { id: "verification-1" },
            data: expect.objectContaining({
                errorCode: "SHRANK_SINCE_PREVIOUS",
                errorMessage: expect.stringContaining(
                    "This Backup has 17 tables; the one before it had 18. If you removed data on purpose",
                ),
                status: "FAILED",
                tableCount: 17,
            }),
        });
    });

    it("fails a Test restore with under half the data of the one before", async () => {
        mocks.findPrevious.mockResolvedValueOnce({ tableCount: 17, restoredSizeBytes: BigInt(16_385) });

        await endedWith();

        expect(mocks.artifactUpdate).not.toHaveBeenCalled();
        expect(mocks.verificationUpdate).toHaveBeenCalledWith({
            where: { id: "verification-1" },
            data: expect.objectContaining({
                errorCode: "SHRANK_SINCE_PREVIOUS",
                errorMessage: expect.stringMatching(
                    /^This Backup restores .+ of data; the one before it restored .+\. If you removed data on purpose/,
                ),
                status: "FAILED",
            }),
        });
    });

    it("passes when the previous reading has no counts, and skips the comparison without a completion time", async () => {
        mocks.findPrevious.mockResolvedValueOnce({ tableCount: null, restoredSizeBytes: null });
        await endedWith();
        expect(mocks.transaction).toHaveBeenCalledOnce();

        await endedWith({}, { completedAt: null });
        expect(mocks.findPrevious).toHaveBeenCalledOnce();
        expect(mocks.transaction).toHaveBeenCalledTimes(2);
    });

    it("passes a Continuous PostgreSQL Test restore the runner recovered and inspected itself", async () => {
        const physical = { ...result, action: "PHYSICAL_RESTORE", recoveredLsn: "0/3000148" };
        mocks.findVerificationUnique.mockResolvedValue({
            ...verification(),
            artifact: { ...verification().artifact, kind: "POSTGRES_PHYSICAL_FULL" },
        });
        mocks.findTask.mockResolvedValue(ended({ output: `${JSON.stringify(physical)}\n` }));

        await backupVerificationReconcilerService.reconcile("verification-1");

        expect(mocks.transaction).toHaveBeenCalledOnce();
    });

    it("fails a Continuous PostgreSQL Test restore whose recovered database lacks an extension its Full had", async () => {
        const physical = { ...result, action: "PHYSICAL_RESTORE", recoveredLsn: "0/3000148" };
        const recorded = verification({}, ["citext", "vector"]);
        mocks.findVerificationUnique.mockResolvedValue({
            ...recorded,
            artifact: { ...recorded.artifact, kind: "POSTGRES_PHYSICAL_FULL" },
        });
        mocks.findTask.mockResolvedValue(ended({ output: `${JSON.stringify(physical)}\n` }));

        await backupVerificationReconcilerService.reconcile("verification-1");

        failedWith("EXTENSIONS_MISSING", "The restored database lacks an extension the backed-up one had: vector.");
    });

    it("refuses a result of another action", async () => {
        mocks.findVerificationUnique.mockResolvedValue({
            ...verification(),
            artifact: { ...verification().artifact, kind: "POSTGRES_PHYSICAL_FULL" },
        });
        mocks.findTask.mockResolvedValue(ended());

        await backupVerificationReconcilerService.reconcile("verification-1");

        failedWith("RUNNER_RESULT_MISMATCH");
    });

    it("passes a Test restore whose restored database has every extension the backed-up one had", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification({}, ["citext"]));
        mocks.findTask.mockResolvedValue(ended());

        await backupVerificationReconcilerService.reconcile("verification-1");

        expect(mocks.transaction).toHaveBeenCalledOnce();
        expect(mocks.artifactUpdate).toHaveBeenCalledWith({
            where: { id: artifactId },
            data: { lastVerifiedAt: new Date("2026-07-15T22:00:00.000Z") },
        });
    });

    it("fails a Test restore whose restored database lacks an extension", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification({}, ["citext", "vector"]));
        mocks.findTask.mockResolvedValue(ended());

        await backupVerificationReconcilerService.reconcile("verification-1");

        failedWith("EXTENSIONS_MISSING", "The restored database lacks an extension the backed-up one had: vector.");
        expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("names the extension a Test restore stopped at because the restored database cannot create it", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification({}, ["vector"]));
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                output: [
                    'pg_restore: creating EXTENSION "vector"',
                    'pg_restore: error: could not execute query: ERROR:  extension "vector" is not available',
                    "HINT:  The extension must first be installed on the system where PostgreSQL is running.",
                    JSON.stringify({ version: 1, status: "FAILED", errorCode: "DATABASE_COMMAND_FAILED" }),
                ].join("\n"),
            }),
        );

        await backupVerificationReconcilerService.reconcile("verification-1");

        failedWith("EXTENSIONS_MISSING", "The restored database lacks an extension the backed-up one had: vector.");
    });

    it("applies the schedule's retention once a Test restore ends, as it kept its Backup from it", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification());
        mocks.findTask.mockResolvedValue({ ...ended(), finishedAt: null });

        await backupVerificationReconcilerService.reconcile("verification-1");
        expect(mocks.enforceRetention).not.toHaveBeenCalled();

        mocks.findTask.mockResolvedValue(ended());
        await backupVerificationReconcilerService.reconcile("verification-1");
        expect(mocks.transaction).toHaveBeenCalledOnce();
        expect(mocks.enforceRetention).toHaveBeenCalledWith("policy-1");
    });

    it("fails with the runner's error code", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification());
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                output: JSON.stringify({ version: 1, status: "FAILED", errorCode: "RESTORE_FAILED" }),
            }),
        );

        await backupVerificationReconcilerService.reconcile("verification-1");

        failedWith("RESTORE_FAILED", "The test restore failed. Its Server gave no reason.");
    });

    it("says the Backup couldn't be read when the runner could not open it from its storage", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification());
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                output: [
                    "backup runner error: backup operation failed (STORAGE_FAILED): open backup artifact: parse completion manifest: invalid character 'd' looking for beginning of value",
                    JSON.stringify({ version: 1, status: "FAILED", errorCode: "STORAGE_FAILED" }),
                ].join("\n"),
            }),
        );

        await backupVerificationReconcilerService.reconcile("verification-1");

        failedWith(
            "STORAGE_FAILED",
            "Fastploy couldn't read this Backup: its files in storage are missing or damaged, or its Storage Connection can't reach them.",
        );
    });

    it("says the Server ran out of disk space, not that the Backup is damaged", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification());
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                output: JSON.stringify({ version: 1, status: "FAILED", errorCode: "DISK_FULL" }),
            }),
        );

        await backupVerificationReconcilerService.reconcile("verification-1");

        failedWith(
            "DISK_FULL",
            "The Server ran out of disk space during the test restore, so this Backup wasn't tested. Fastploy found nothing wrong with the Backup. Free up disk space on the Server, then test it again.",
        );
    });

    it("closes a Test restore whose task something else stopped, such as its App's deletion", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification());
        mocks.findTask.mockResolvedValue(ended({ state: "FAILED", cancelled: true, output: "" }));

        await backupVerificationReconcilerService.reconcile("verification-1");

        expect(mocks.verificationUpdateMany).toHaveBeenCalledExactlyOnceWith({
            where: { id: "verification-1", status: { in: ["PENDING", "RUNNING"] } },
            data: expect.objectContaining({ status: "CANCELLED", activeKey: null, errorCode: "CANCELLED_BY_USER" }),
        });
    });

    it("leaves a Test restore its cancellation already closed", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification({ status: "CANCELLED" }));
        mocks.findTask.mockResolvedValue(ended({ state: "FAILED", cancelled: true, output: "" }));

        await backupVerificationReconcilerService.reconcile("verification-1");

        expect(mocks.verificationUpdateMany).not.toHaveBeenCalled();
    });

    it("waits for a running task, and stops one past its deadline", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification());
        mocks.findTask.mockResolvedValue(ended({ finishedAt: null }));
        await backupVerificationReconcilerService.reconcile("verification-1");
        expect(mocks.verificationUpdateMany).not.toHaveBeenCalled();

        mocks.findVerificationUnique.mockResolvedValue(
            verification({ startedAt: new Date(Date.now() - 2 * 86_400_000) }),
        );
        await backupVerificationReconcilerService.reconcile("verification-1");
        failedWith("RUNNER_DEADLINE_EXCEEDED");
        expect(mocks.cancelTask).toHaveBeenCalledWith("task-1");
    });

    describe("a Volume Backup's Test restore", () => {
        const volumeResult = {
            version: 1,
            action: "RESTORE",
            status: "COMPLETED",
            runId: "verification-1",
            artifactId,
            durationMs: 2_000,
            restoreVerified: true,
            restoredSizeBytes: 4_096,
            fileCount: 3,
            completedAt: "2026-12-13T04:31:00.000Z",
        };
        const restoredWith = (answer: Record<string, unknown>, artifact: Record<string, unknown> = {}) => {
            const row = verification({ volumeHandle: "throwaway-1", serverId: "server-1" });
            mocks.findVerificationUnique.mockResolvedValue({
                ...row,
                artifact: { ...row.artifact, kind: "VOLUME", fileCount: 3, fileBytes: BigInt(4_096), ...artifact },
            });
            mocks.findTask.mockResolvedValue(ended({ output: `${JSON.stringify({ ...volumeResult, ...answer })}\n` }));
            return backupVerificationReconcilerService.reconcile("verification-1");
        };

        it("passes when the runner restored as many files and bytes as the Backup listed, and records them", async () => {
            await restoredWith({});

            expect(mocks.verificationUpdate).toHaveBeenCalledWith({
                where: { id: "verification-1" },
                data: expect.objectContaining({
                    status: "COMPLETED",
                    restoreVerified: true,
                    fileCount: 3,
                    restoredSizeBytes: BigInt(4_096),
                    reportJson: expect.objectContaining({ fileCount: 3 }),
                }),
            });
            expect(mocks.artifactUpdate).toHaveBeenCalledWith({
                where: { id: artifactId },
                data: { lastVerifiedAt: new Date(volumeResult.completedAt) },
            });
        });

        it("fails when it restored other files than the Backup listed, and keeps the Backup unverified", async () => {
            await restoredWith({ fileCount: 2, restoredSizeBytes: 1_024 });

            expect(mocks.verificationUpdate).toHaveBeenCalledWith({
                where: { id: "verification-1" },
                data: expect.objectContaining({
                    status: "FAILED",
                    errorCode: "VOLUME_FILES_MISMATCH",
                    errorMessage: "The test restore wrote 2 files (1 KB); the Backup listed 3 files (4 KB).",
                    fileCount: 2,
                }),
            });
            expect(mocks.transaction).not.toHaveBeenCalled();
        });

        it("counts an empty Volume, which the runner reports without a file count", async () => {
            await restoredWith(
                { fileCount: undefined, restoredSizeBytes: undefined },
                { fileCount: 1, fileBytes: BigInt(0) },
            );

            expect(mocks.verificationUpdate).toHaveBeenCalledWith({
                where: { id: "verification-1" },
                data: expect.objectContaining({
                    errorCode: "VOLUME_FILES_MISMATCH",
                    errorMessage: "The test restore wrote 0 files (0 B); the Backup listed 1 file (0 B).",
                }),
            });
        });

        it("does not compare a Backup taken before its files were recorded", async () => {
            await restoredWith({ fileCount: 7 }, { fileCount: null, fileBytes: null });

            expect(mocks.transaction).toHaveBeenCalledOnce();
            expect(mocks.verificationUpdate).toHaveBeenCalledWith(
                expect.objectContaining({ data: expect.objectContaining({ status: "COMPLETED", fileCount: 7 }) }),
            );
        });

        it("refuses a result that did not restore, such as a read-only verification", async () => {
            await restoredWith({ action: "VERIFY" });

            failedWith("RUNNER_RESULT_MISMATCH");
        });

        it("says a Backup whose files don't match its manifest would not restore", async () => {
            mocks.findVerificationUnique.mockResolvedValue(verification({ volumeHandle: "throwaway-1" }));
            mocks.findTask.mockResolvedValue(
                ended({
                    state: "FAILED",
                    output: JSON.stringify({ version: 1, status: "FAILED", errorCode: "VOLUME_MANIFEST_MISMATCH" }),
                }),
            );

            await backupVerificationReconcilerService.reconcile("verification-1");

            failedWith(
                "VOLUME_MANIFEST_MISMATCH",
                "The Backup's files don't match its manifest, so it would not restore.",
            );
        });

        it("waits an hour for its Server to make the throwaway Volume, then fails and applies retention", async () => {
            const making = (minutes: number) =>
                verification({
                    status: "PENDING",
                    taskId: null,
                    volumeHandle: "throwaway-1",
                    serverId: "server-1",
                    updatedAt: new Date(Date.now() - minutes * 60_000),
                });
            mocks.findVerificationUnique.mockResolvedValue(making(30));
            await backupVerificationReconcilerService.reconcile("verification-1");
            expect(mocks.verificationUpdateMany).not.toHaveBeenCalled();
            expect(mocks.enforceRetention).not.toHaveBeenCalled();

            mocks.findVerificationUnique.mockResolvedValue(making(61));
            await backupVerificationReconcilerService.reconcile("verification-1");
            failedWith("VOLUME_SERVER_UNANSWERED", expect.stringContaining("within an hour"));
            expect(mocks.enforceRetention).toHaveBeenCalledWith("policy-1");
        });
    });

    it("looks again each time for a Server with the room a waiting Test restore needs, however long it waits", async () => {
        mocks.findVerificationUnique.mockResolvedValue(
            verification({
                status: "PENDING",
                taskId: null,
                serverId: null,
                createdAt: new Date(0),
                updatedAt: new Date(0),
            }),
        );
        await backupVerificationReconcilerService.reconcile("verification-1");
        expect(mocks.place).toHaveBeenCalledExactlyOnceWith("verification-1");
        expect(mocks.verificationUpdateMany).not.toHaveBeenCalled();
        expect(mocks.enforceRetention).not.toHaveBeenCalled();

        mocks.place.mockResolvedValueOnce("It fits nowhere.");
        await backupVerificationReconcilerService.reconcile("verification-1");
        expect(mocks.enforceRetention).toHaveBeenCalledWith("policy-1");
    });

    it("stops a running Test restore once its Server has less than a tenth of its Volume space free", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification());
        mocks.findTask.mockResolvedValue({ id: "task-1", serverId: "server-1", finishedAt: null });
        mocks.isBelowFree.mockResolvedValue(true);

        await backupVerificationReconcilerService.reconcile("verification-1");

        expect(mocks.isBelowFree).toHaveBeenCalledWith("server-1", 0.1);
        failedWith("SERVER_LOW_ON_SPACE", expect.stringContaining("The Backup wasn't tested."));
        expect(mocks.cancelTask).toHaveBeenCalledExactlyOnceWith("task-1");
    });

    it("fails a Test restore whose task is gone, once it has been quiet a while", async () => {
        mocks.findVerificationUnique.mockResolvedValue(verification());
        await backupVerificationReconcilerService.reconcile("verification-1");
        expect(mocks.verificationUpdateMany).not.toHaveBeenCalled();

        mocks.findVerificationUnique.mockResolvedValue(verification({ updatedAt: new Date(Date.now() - 11 * 60_000) }));
        await backupVerificationReconcilerService.reconcile("verification-1");
        failedWith("RUNNER_MISSING");
    });
});

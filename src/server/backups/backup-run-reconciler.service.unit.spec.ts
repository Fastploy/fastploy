const mocks = vi.hoisted(() => ({
    findRun: vi.fn(),
    findRuns: vi.fn(),
    runUpdateMany: vi.fn(),
    artifactUpdate: vi.fn(),
    findTask: vi.fn(),
    findEndedTask: vi.fn(),
    cancelTask: vi.fn(),
    unconfirmed: vi.fn(),
    removeRun: vi.fn(),
    startAttempt: vi.fn(),
    enforceRetention: vi.fn(),
    continueAfterSafetyBackup: vi.fn(),
    failAfterSafetyBackup: vi.fn(),
    startVerification: vi.fn(),
    snapshotTaken: vi.fn(),
}));

vi.mock("../adapters/db.client", () => {
    const client = {
        backupArtifact: { update: mocks.artifactUpdate },
        backupRun: { findUnique: mocks.findRun, findMany: mocks.findRuns, updateMany: mocks.runUpdateMany },
        task: { findUnique: mocks.findTask, findFirst: mocks.findEndedTask },
        $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(client),
    };
    return { default: { client } };
});
vi.mock("../runtime/task.service", () => ({ default: { cancel: mocks.cancelTask } }));
vi.mock("./backup-storage.service", () => ({
    default: { unconfirmed: mocks.unconfirmed, removeRun: mocks.removeRun },
}));
vi.mock("./backup-execution.service", () => ({ default: { startAttempt: mocks.startAttempt } }));
vi.mock("./backup-retention.service", () => ({ default: { enforce: mocks.enforceRetention } }));
vi.mock("./database-restore.service", () => ({
    default: {
        continueAfterSafetyBackup: mocks.continueAfterSafetyBackup,
        failAfterSafetyBackup: mocks.failAfterSafetyBackup,
    },
}));
vi.mock("./backup-verification.service", () => ({ default: { start: mocks.startVerification } }));
vi.mock("./volume-backup.service", () => ({ default: { snapshotTaken: mocks.snapshotTaken } }));

import backupRunReconcilerService, { failureMessage } from "./backup-run-reconciler.service";

const ARTIFACT = "f7fb0012-702b-4239-888c-3dc2dd25f36e";
const OBJECT_KEY = "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data";
const SHA = "a".repeat(64);

const run = (overrides: Record<string, unknown> = {}) => ({
    id: "run-1",
    organizationId: "organization-1",
    policyId: "policy-1",
    status: "RUNNING",
    taskId: "t-1",
    attemptCount: 1,
    startedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    artifact: { id: ARTIFACT, kind: "DATABASE_LOGICAL", objectKey: OBJECT_KEY },
    policy: {
        storageConnectionId: "storage-1",
        databaseEngine: "POSTGRESQL",
        verificationMode: "AFTER_BACKUP",
        maxAttempts: 2,
    },
    ...overrides,
});

const result = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
        version: 1,
        action: "BACKUP",
        status: "COMPLETED",
        runId: "run-1",
        artifactId: ARTIFACT,
        objectKey: OBJECT_KEY,
        metadataObjectKey: `${OBJECT_KEY}.metadata.json`,
        storedBytes: 1_024,
        rawBytes: 2_048,
        durationMs: 500,
        sha256: SHA,
        extensions: ["citext"],
        completedAt: "2026-12-08T10:00:00.000Z",
        ...overrides,
    });

const ended = (overrides: Record<string, unknown> = {}) => ({
    id: "t-1",
    state: "SUCCEEDED",
    finishedAt: new Date(),
    createdAt: new Date(),
    error: null,
    cancelled: false,
    timedOut: false,
    lost: false,
    output: `pg_dump: dumping contents of table "public.notes"\n${result()}\n`,
    ...overrides,
});

const failedWith = () =>
    mocks.runUpdateMany.mock.calls.map(([{ data }]) => data).find((data) => data.status === "FAILED");

describe("BackupRunReconcilerService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findRun.mockResolvedValue(run());
        mocks.findTask.mockResolvedValue(ended());
        mocks.runUpdateMany.mockResolvedValue({ count: 1 });
        mocks.unconfirmed.mockResolvedValue(undefined);
        mocks.removeRun.mockResolvedValue(undefined);
        mocks.enforceRetention.mockResolvedValue(undefined);
        mocks.continueAfterSafetyBackup.mockResolvedValue(undefined);
        mocks.failAfterSafetyBackup.mockResolvedValue(undefined);
        mocks.startVerification.mockResolvedValue(undefined);
    });

    it("completes a run only once its storage holds the Backup the runner reported, then runs what follows", async () => {
        await backupRunReconcilerService.reconcile("run-1");

        expect(mocks.unconfirmed).toHaveBeenCalledWith(
            { id: "policy-1", organizationId: "organization-1", storageConnectionId: "storage-1" },
            {
                objectKey: OBJECT_KEY,
                metadataObjectKey: `${OBJECT_KEY}.metadata.json`,
                sha256: SHA,
                storedBytes: 1_024,
            },
        );
        expect(mocks.runUpdateMany).toHaveBeenCalledWith({
            where: { id: "run-1", status: { in: ["PENDING", "RUNNING"] }, taskId: "t-1" },
            data: expect.objectContaining({ status: "COMPLETED", activeKey: null, durationMs: 500 }),
        });
        expect(mocks.artifactUpdate).toHaveBeenCalledWith({
            where: { id: ARTIFACT },
            data: expect.objectContaining({ sha256: SHA, sizeBytes: BigInt(1_024), databaseExtensions: ["citext"] }),
        });
        expect(mocks.continueAfterSafetyBackup).toHaveBeenCalledWith("run-1");
        expect(mocks.enforceRetention).toHaveBeenCalledWith("policy-1");
        expect(mocks.startVerification).toHaveBeenCalledWith("organization-1", ARTIFACT, { trigger: "AFTER_BACKUP" });
    });

    it("records a Volume Backup's files and bytes, which its Test restores compare with, and none for a database's", async () => {
        mocks.findRun.mockResolvedValue(run({ artifact: { id: ARTIFACT, kind: "VOLUME", objectKey: OBJECT_KEY } }));
        mocks.findTask.mockResolvedValue(
            ended({ output: `${result({ action: "BACKUP", fileCount: 3, restoredSizeBytes: 4_096 })}\n` }),
        );
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.artifactUpdate.mock.calls[0][0].data).toMatchObject({ fileCount: 3, fileBytes: BigInt(4_096) });

        // An empty Volume: the runner leaves out what counts nothing.
        mocks.findTask.mockResolvedValue(ended({ output: `${result()}\n` }));
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.artifactUpdate.mock.calls[1][0].data).toMatchObject({ fileCount: 0, fileBytes: BigInt(0) });

        mocks.findRun.mockResolvedValue(run());
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.artifactUpdate.mock.calls[2][0].data).not.toHaveProperty("fileCount");
    });

    it("never counts a Backup its storage does not hold as reported, and deletes what the run wrote", async () => {
        mocks.findRun.mockResolvedValue(run({ attemptCount: 2 }));
        mocks.unconfirmed.mockResolvedValue("The Backup's parts list is missing from its storage.");

        await backupRunReconcilerService.reconcile("run-1");

        expect(mocks.artifactUpdate).not.toHaveBeenCalled();
        expect(mocks.removeRun).toHaveBeenCalledWith(
            { id: "policy-1", organizationId: "organization-1", storageConnectionId: "storage-1" },
            "run-1",
        );
        expect(failedWith()).toMatchObject({
            errorCode: "RUNNER_RESULT_MISMATCH",
            errorMessage: "Fastploy couldn't confirm the Backup finished. Run it again.",
        });
        expect(mocks.failAfterSafetyBackup).toHaveBeenCalledWith("run-1");
        expect(mocks.startVerification).not.toHaveBeenCalled();
    });

    it("refuses a result that names another Backup without reading the storage", async () => {
        mocks.findRun.mockResolvedValue(run({ attemptCount: 2 }));
        mocks.findTask.mockResolvedValue(ended({ output: result({ runId: "run-2" }) }));

        await backupRunReconcilerService.reconcile("run-1");

        expect(mocks.unconfirmed).not.toHaveBeenCalled();
        expect(failedWith()).toMatchObject({ errorCode: "RUNNER_RESULT_MISMATCH" });
    });

    it("starts the next attempt of a failed run while the schedule allows one, after deleting what it left", async () => {
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                error: "The command exited with code 1.",
                output: '{"version":1,"status":"FAILED","errorCode":"STORAGE_FAILED"}',
            }),
        );

        await backupRunReconcilerService.reconcile("run-1");

        expect(mocks.removeRun).toHaveBeenCalledBefore(mocks.startAttempt);
        expect(mocks.startAttempt).toHaveBeenCalledWith("run-1", 2);
        expect(failedWith()).toBeUndefined();
    });

    it("starts another attempt of a run its Server lost, then says what happened", async () => {
        const lost = ended({ state: "FAILED", lost: true, error: "The Server restarted.", output: null });
        mocks.findTask.mockResolvedValue(lost);
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.startAttempt).toHaveBeenCalledWith("run-1", 2);

        mocks.findRun.mockResolvedValue(run({ attemptCount: 2 }));
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.startAttempt).toHaveBeenCalledTimes(1);
        expect(failedWith()).toMatchObject({
            errorCode: "RUNNER_INTERRUPTED",
            errorMessage: failureMessage("RUNNER_INTERRUPTED", ""),
        });
    });

    it("fails a run whose database ran out of disk space at once, because another attempt would too", async () => {
        mocks.findTask.mockResolvedValue(
            ended({ state: "FAILED", output: '{"version":1,"status":"FAILED","errorCode":"DISK_FULL"}' }),
        );

        await backupRunReconcilerService.reconcile("run-1");

        expect(mocks.startAttempt).not.toHaveBeenCalled();
        expect(failedWith()).toMatchObject({
            errorCode: "DISK_FULL",
            errorMessage:
                "The disk filled up during the Backup, so nothing was kept. Make the database's Volume larger or free up disk space on its Server, then back it up again.",
        });
    });

    it("fails a run whose last attempt failed, with what the runner's error code means", async () => {
        mocks.findRun.mockResolvedValue(run({ attemptCount: 2 }));
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                output: 'pg_dump: error: permission denied for table secrets\n{"version":1,"status":"FAILED","errorCode":"DATABASE_COMMAND_FAILED"}',
            }),
        );

        await backupRunReconcilerService.reconcile("run-1");

        expect(mocks.startAttempt).not.toHaveBeenCalled();
        expect(failedWith()).toMatchObject({
            status: "FAILED",
            activeKey: null,
            errorCode: "DATABASE_COMMAND_FAILED",
            errorMessage: failureMessage("DATABASE_COMMAND_FAILED", "permission denied"),
        });
    });

    it("says the database didn't answer when the runner waited for it in vain, as for a stopped database", async () => {
        mocks.findRun.mockResolvedValue(run({ attemptCount: 2 }));
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                output: [
                    "backup runner error: backup operation failed (DATABASE_COMMAND_FAILED): database at svc-app-mysql-007bc03e:3306 was not ready before timeout; last error: dial tcp 10.43.0.6:3306: connect: connection refused: context deadline exceeded",
                    '{"version":1,"status":"FAILED","errorCode":"DATABASE_COMMAND_FAILED"}',
                ].join("\n"),
            }),
        );

        await backupRunReconcilerService.reconcile("run-1");

        expect(failedWith()).toMatchObject({
            errorCode: "DATABASE_COMMAND_FAILED",
            errorMessage:
                "The database didn't answer, so nothing was backed up. Check that it is deployed and running, then back it up again.",
        });
    });

    it("fails at once, saying why, when the Server cannot pull the runner image", async () => {
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                output: null,
                error: "The image ghcr.io/fastploy/backup-runner@sha256:abc could not be pulled: not found",
            }),
        );

        await backupRunReconcilerService.reconcile("run-1");

        expect(mocks.startAttempt).not.toHaveBeenCalled();
        expect(failedWith()).toMatchObject({
            errorCode: "RUNNER_IMAGE_UNAVAILABLE",
            errorMessage:
                "The Server could not download the backup tool (ghcr.io/fastploy/backup-runner@sha256:abc). Check that the image exists and the Server can reach its registry.",
        });
    });

    it("fails a run that exited 0 without a result line, as unconfirmed", async () => {
        mocks.findRun.mockResolvedValue(run({ attemptCount: 2 }));
        mocks.findTask.mockResolvedValue(ended({ output: "dumped\n" }));

        await backupRunReconcilerService.reconcile("run-1");

        expect(failedWith()).toMatchObject({ errorCode: "RUNNER_RESULT_UNREADABLE" });
    });

    it("leaves a run alone while its task runs, and fails it once it is past its day", async () => {
        mocks.findTask.mockResolvedValue(ended({ finishedAt: null }));
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.runUpdateMany).not.toHaveBeenCalled();

        mocks.findRun.mockResolvedValue(run({ startedAt: new Date(Date.now() - 25 * 3_600_000) }));
        await backupRunReconcilerService.reconcile("run-1");
        expect(failedWith()).toMatchObject({ errorCode: "RUNNER_DEADLINE_EXCEEDED" });
        expect(mocks.cancelTask).toHaveBeenCalledWith("t-1");
    });

    it("fails a run whose task is gone, once it had time to start one", async () => {
        mocks.findTask.mockResolvedValue(null);
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.runUpdateMany).not.toHaveBeenCalled();

        mocks.findRun.mockResolvedValue(run({ taskId: null, updatedAt: new Date(Date.now() - 11 * 60_000) }));
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.runUpdateMany).toHaveBeenCalledWith({
            where: { id: "run-1", status: { in: ["PENDING", "RUNNING"] }, taskId: null },
            data: expect.objectContaining({ status: "FAILED", errorCode: "RUNNER_MISSING" }),
        });
    });

    it("starts a Volume Backup's task once its snapshot was taken, and fails it only after waiting for one", async () => {
        const volume = { id: ARTIFACT, kind: "VOLUME", objectKey: OBJECT_KEY };
        mocks.findTask.mockResolvedValue(null);
        mocks.findRun.mockResolvedValue(
            run({ status: "PENDING", taskId: null, artifact: volume, updatedAt: new Date(Date.now() - 11 * 60_000) }),
        );
        // The snapshot was taken while the worker missed it: its task starts now, and the run is not failed.
        mocks.snapshotTaken.mockResolvedValueOnce(true);
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.snapshotTaken).toHaveBeenCalledWith("run-1");
        expect(mocks.runUpdateMany).not.toHaveBeenCalled();

        mocks.snapshotTaken.mockResolvedValueOnce(false);
        await backupRunReconcilerService.reconcile("run-1");
        expect(failedWith()).toMatchObject({ errorCode: "RUNNER_MISSING" });
    });

    it("fails a Volume Backup's attempt with what the runner said of a file it cannot keep", async () => {
        mocks.findRun.mockResolvedValue(
            run({ artifact: { id: ARTIFACT, kind: "VOLUME", objectKey: OBJECT_KEY }, attemptCount: 1 }),
        );
        mocks.findTask.mockResolvedValue(
            ended({
                state: "FAILED",
                output: `${result({ status: "FAILED", errorCode: "VOLUME_FILE_UNSUPPORTED", error: "a socket" })}\n`,
            }),
        );

        await backupRunReconcilerService.reconcile("run-1");

        expect(failedWith()).toMatchObject({ errorCode: "VOLUME_FILE_UNSUPPORTED" });
        expect(mocks.startAttempt).not.toHaveBeenCalled();
    });

    it("records nothing for a task someone cancelled, and deletes what a stopped run wrote once its task ended", async () => {
        mocks.findTask.mockResolvedValue(ended({ state: "FAILED", cancelled: true, output: null }));
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.runUpdateMany).not.toHaveBeenCalled();

        mocks.findRun.mockResolvedValue(run({ status: "CANCELLED" }));
        mocks.findEndedTask.mockResolvedValue({ id: "t-1" });
        await backupRunReconcilerService.reconcile("run-1");
        expect(mocks.removeRun).toHaveBeenCalledWith(expect.objectContaining({ id: "policy-1" }), "run-1");
    });

    it("does not record an attempt a newer one replaced", async () => {
        mocks.runUpdateMany.mockResolvedValue({ count: 0 });

        await backupRunReconcilerService.reconcile("run-1");

        expect(mocks.artifactUpdate).not.toHaveBeenCalled();
        expect(mocks.enforceRetention).not.toHaveBeenCalled();
    });

    it("finds runs still open 15 minutes after they should have closed", async () => {
        const now = new Date("2026-12-08T12:00:00.000Z");
        mocks.findRuns.mockResolvedValue([]);

        await backupRunReconcilerService.findStuckRuns(now);

        expect(mocks.findRuns).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    OR: [
                        { status: "PENDING", updatedAt: { lt: new Date("2026-12-08T11:35:00.000Z") } },
                        { status: "RUNNING", startedAt: { lt: new Date("2026-12-07T11:30:00.000Z") } },
                    ],
                },
            }),
        );
    });
});

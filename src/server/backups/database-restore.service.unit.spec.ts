const mocks = vi.hoisted(() => ({
    cancelTask: vi.fn(),
    createRestore: vi.fn(),
    decrypt: vi.fn(),
    findArtifact: vi.fn(),
    findPolicy: vi.fn(),
    findRestore: vi.fn(),
    getApp: vi.fn(),
    getDatabase: vi.fn(),
    mountForRestore: vi.fn(),
    runCredentials: vi.fn(),
    startOwn: vi.fn(),
    source: vi.fn(),
    startPostgres: vi.fn(),
    startBackup: vi.fn(),
    updateRestore: vi.fn(),
    artifactLock: vi.fn(),
    measured: vi.fn(),
    dataVolume: vi.fn(),
    shortage: vi.fn(),
    restoreKind: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: (fn: (tx: unknown) => unknown) =>
                fn({
                    $executeRaw: vi.fn(),
                    $queryRaw: mocks.artifactLock,
                    appDeployment: { updateMany: vi.fn() },
                    app: { findFirst: vi.fn().mockResolvedValue({ id: "app-1" }) },
                    restoreRun: { create: mocks.createRestore },
                }),
            backupArtifact: { findFirst: mocks.findArtifact },
            backupPolicy: { findFirst: mocks.findPolicy },
            backupVerification: { findFirst: mocks.measured },
            restoreRun: {
                create: mocks.createRestore,
                findFirst: mocks.findRestore,
                findUnique: mocks.restoreKind,
                update: mocks.updateRestore,
                updateMany: mocks.updateRestore,
            },
        },
    },
}));
vi.mock("../deployments/app-deployment.service", () => ({
    default: { withAppLock: (_id: string, fn: () => unknown) => fn(), assertNotHeld: vi.fn() },
}));
vi.mock("../apps/app.service", () => ({ default: { getExtendedForExecution: mocks.getApp } }));
vi.mock("./backup-execution.service", () => ({ default: { startSafety: mocks.startBackup } }));
vi.mock("../runtime/task.service", () => ({ default: { startOwn: mocks.startOwn, cancel: mocks.cancelTask } }));
vi.mock("../runtime/volume.service", () => ({
    default: { dataVolumeOf: mocks.dataVolume, restoreShortage: mocks.shortage },
}));
vi.mock("../apps/postgres-extension.service", () => ({ default: { mountForRestore: mocks.mountForRestore } }));
vi.mock("./backup-live.utils", () => ({ restoreRunChanged: vi.fn() }));
vi.mock("./backup-storage.service", () => ({ default: { runCredentials: mocks.runCredentials } }));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: mocks.decrypt } };
});
vi.mock("./volume-restore.service", () => ({ default: { startPostgres: mocks.startPostgres } }));
vi.mock("../apps/app-template.utils", () => ({ AppTemplateUtils: { getDatabaseModelFromApp: mocks.getDatabase } }));
vi.mock("./backup-policy.utils", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./backup-policy.utils")>();
    return {
        ...actual,
        default: {
            databaseSource: mocks.source,
            assertRestorableInto: actual.default.assertRestorableInto.bind(actual.default),
            assertMayHoldStorageKey: actual.default.assertMayHoldStorageKey.bind(actual.default),
        },
    };
});

import databaseRestoreService from "./database-restore.service";

const restoredArtifact = {
    id: "f7fb0012-702b-4239-888c-3dc2dd25f36e",
    objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
    run: {
        policyId: "policy-1",
        policy: {
            id: "policy-1",
            databaseEngine: "POSTGRESQL",
            encryptedRecoveryKey: "encrypted-key",
            storageConnectionId: "storage-1",
            storageConnection: { name: "Offsite", managed: false, endpoint: "https://s3.example.com", roleArn: null },
        },
    },
};

const GIB = 1024 ** 3;
const runningRestore = {
    id: "restore-1",
    organizationId: "organization-1",
    targetAppId: "app-1",
    status: "RUNNING",
    taskId: null,
    attempt: 1,
    updatedAt: new Date(),
};

describe("DatabaseRestoreService", () => {
    const artifact = restoredArtifact;
    const targetApp = {
        id: "app-1",
        appType: "POSTGRES",
        containerImageSource: "postgres:18-alpine",
        environmentId: "environment-1",
        projectId: "project-1",
        previewSourceAppId: null,
        environment: { computeId: "compute-1", type: "PRODUCTION" },
        project: { organizationId: "organization-1" },
    };
    const originalImage = process.env.FP_BACKUP_RUNNER_IMAGE;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findRestore.mockResolvedValue({ id: "restore-1" });
        mocks.artifactLock.mockResolvedValue([{ deletedAt: null, deletionStatus: null }]);
        process.env.FP_BACKUP_RUNNER_IMAGE = `runner@sha256:${"a".repeat(64)}`;
        mocks.findArtifact.mockResolvedValue(artifact);
        mocks.findPolicy.mockResolvedValue({ id: "safety-policy-1" });
        mocks.getApp.mockResolvedValue(targetApp);
        mocks.source.mockReturnValue({ engine: "POSTGRESQL", version: "18" });
        mocks.startBackup.mockResolvedValue({ id: "safety-run-1" });
        mocks.createRestore.mockImplementation(async ({ data }) => data);
        mocks.updateRestore.mockImplementation(async ({ data, where }) => ({ id: where.id, ...data, count: 1 }));
        mocks.getDatabase.mockReturnValue({
            hostname: "database",
            port: 5432,
            databaseName: "application",
            username: "backup",
            password: "database-secret",
        });
        mocks.runCredentials.mockResolvedValue({
            endpoint: "https://storage.example.com",
            region: "auto",
            bucket: "backups",
            accessKey: "access",
            secretKey: "storage-secret",
            usePathStyle: false,
            skipTlsVerify: false,
        });
        mocks.decrypt.mockReturnValue("recovery-key");
        mocks.mountForRestore.mockResolvedValue(undefined);
        mocks.startOwn.mockResolvedValue({ id: "task-1" });
        mocks.cancelTask.mockResolvedValue(undefined);
    });

    afterEach(() => {
        if (originalImage === undefined) delete process.env.FP_BACKUP_RUNNER_IMAGE;
        else process.env.FP_BACKUP_RUNNER_IMAGE = originalImage;
    });

    it("restores only a live schedule's Backup, and never into an older server", async () => {
        mocks.findArtifact.mockResolvedValue({
            ...artifact,
            run: { ...artifact.run, policy: { ...artifact.run.policy, databaseVersion: "18" } },
        });
        mocks.source.mockReturnValue({ engine: "POSTGRESQL", version: "17" });

        await expect(databaseRestoreService.start("organization-1", artifact.id, "app-1")).rejects.toThrow(
            "This Backup is from PostgreSQL 18 and restores into PostgreSQL 18 or newer, not 17.",
        );
        expect(mocks.createRestore).not.toHaveBeenCalled();
        expect(mocks.findArtifact).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    run: {
                        organizationId: "organization-1",
                        status: "COMPLETED",
                        policy: { deletedAt: null },
                    },
                }),
            }),
        );
    });

    it("refuses, before saving anything, to restore from a bucket's own key into a non-Production database", async () => {
        mocks.getApp.mockResolvedValue({ ...targetApp, environment: { ...targetApp.environment, type: "STAGING" } });

        await expect(databaseRestoreService.start("organization-1", artifact.id, "app-1")).rejects.toThrow(
            "The key of Offsite reaches its whole bucket, so only Production Environments back up to it and restore from it.",
        );
        expect(mocks.createRestore).not.toHaveBeenCalled();
        expect(mocks.startBackup).not.toHaveBeenCalled();
    });

    it.each([
        ["recorded", { fileBytes: BigInt(12 * GIB) }, null],
        ["measured by a Test restore", {}, { restoredSizeBytes: BigInt(12 * GIB) }],
    ])(
        "refuses, before saving anything, a Backup %s larger than the Volume and its Server hold",
        async (_, recorded, measured) => {
            mocks.findArtifact.mockResolvedValue({ ...artifact, ...recorded });
            mocks.measured.mockResolvedValueOnce(measured);
            mocks.dataVolume.mockResolvedValueOnce({ serverId: "server-1", imageBytes: 10 * GIB });
            mocks.shortage.mockResolvedValueOnce({ server: "compute-a", roomBytes: GIB });

            await expect(databaseRestoreService.start("organization-1", artifact.id, "app-1")).rejects.toThrow(
                "This restore needs 12 GB in the database's Volume, which holds 10 GB, and compute-a has 1 GB of Volume space to spare, with a tenth kept free. Delete Volumes or restore points on that Server, then restore again. Nothing was changed.",
            );
            expect(mocks.shortage).toHaveBeenCalledWith(expect.anything(), "server-1", {
                imageBytes: 2 * GIB,
                writtenBytes: 2 * GIB,
                reserve: 0.1,
            });
            expect(mocks.createRestore).not.toHaveBeenCalled();
            expect(mocks.startBackup).not.toHaveBeenCalled();
        },
    );

    it("starts a restore larger than its Volume when the Server has the room to make the Volume larger", async () => {
        mocks.findArtifact.mockResolvedValue({ ...artifact, fileBytes: BigInt(12 * GIB) });
        mocks.dataVolume.mockResolvedValueOnce({ serverId: "server-1", imageBytes: 10 * GIB });
        mocks.shortage.mockResolvedValueOnce(null);

        await databaseRestoreService.start("organization-1", artifact.id, "app-1");

        expect(mocks.startBackup).toHaveBeenCalledWith("organization-1", "safety-policy-1");
    });

    it("undoes a restore that left its database empty with the saved copy, and saves nothing first", async () => {
        mocks.findRestore
            .mockResolvedValueOnce({
                preRestoreArtifactId: "safety-artifact-1",
                targetAppId: "app-1",
                databaseEmptied: true,
            })
            .mockResolvedValueOnce({
                ...runningRestore,
                artifact: restoredArtifact,
                preRestoreArtifact: { ...restoredArtifact, id: "9c1e2b1c-4d55-4c5e-8a3f-0f5b6f1b7a11" },
                puttingBack: true,
            });

        await databaseRestoreService.rollback("organization-1", "restore-0");

        expect(mocks.createRestore).toHaveBeenCalledWith({
            data: expect.objectContaining({
                status: "RUNNING",
                puttingBack: true,
                artifactId: "safety-artifact-1",
                preRestoreArtifactId: "safety-artifact-1",
            }),
        });
        expect(mocks.startBackup).not.toHaveBeenCalled();
        expect(restoreSpec().artifactId).toBe("9c1e2b1c-4d55-4c5e-8a3f-0f5b6f1b7a11");
    });

    it("says why the saved copy could not start to go back", async () => {
        mocks.findRestore
            .mockResolvedValueOnce({
                preRestoreArtifactId: "safety-artifact-1",
                targetAppId: "app-1",
                databaseEmptied: true,
            })
            .mockRejectedValueOnce(new Error("no connection"));

        await expect(databaseRestoreService.rollback("organization-1", "restore-0")).rejects.toThrow("no connection");

        expect(mocks.updateRestore).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    status: "FAILED",
                    errorCode: "SCHEDULE_FAILED",
                    errorMessage: "Couldn't start putting back the saved data on your Compute. Try again.",
                }),
            }),
        );
    });

    it("creates a protected pre-Restore recovery point before scheduling destructive work", async () => {
        await databaseRestoreService.start("organization-1", artifact.id, "app-1");

        expect(mocks.createRestore).toHaveBeenCalledWith({
            data: expect.objectContaining({ activeTargetKey: "database:app-1", status: "PREPARING" }),
        });
        expect(mocks.startBackup).toHaveBeenCalledWith("organization-1", "safety-policy-1");
        expect(mocks.updateRestore).toHaveBeenCalledWith({
            where: { id: expect.any(String), status: "PREPARING" },
            data: { preRestoreBackupRunId: "safety-run-1" },
        });
        expect(mocks.startOwn).not.toHaveBeenCalled();
    });

    it("refuses a database without a Database schedule that is on, and says what to turn on", async () => {
        mocks.findPolicy.mockResolvedValue(null);
        mocks.getApp.mockResolvedValue({ ...targetApp, name: "cart" });

        await expect(databaseRestoreService.start("organization-1", artifact.id, "app-1")).rejects.toThrow(
            "cart needs a Database backup schedule that is on",
        );
        expect(mocks.createRestore).not.toHaveBeenCalled();
    });

    it("does not start a Restore from a Backup that retention is deleting", async () => {
        mocks.artifactLock.mockResolvedValueOnce([{ deletedAt: null, deletionStatus: "RUNNING" }]);

        await expect(databaseRestoreService.start("organization-1", artifact.id, "app-1")).rejects.toThrow(
            "This Backup is being deleted. Choose another one.",
        );
        expect(mocks.artifactLock.mock.calls[0].slice(1)).toEqual([artifact.id]);
        expect(mocks.createRestore).not.toHaveBeenCalled();
        expect(mocks.startBackup).not.toHaveBeenCalled();
    });

    it("does not start a Restore from a Backup of a database being deleted", async () => {
        mocks.artifactLock
            .mockResolvedValueOnce([{ deletedAt: null, deletionStatus: null }])
            .mockResolvedValueOnce([{ deletionStatus: "PENDING" }]);

        await expect(databaseRestoreService.start("organization-1", artifact.id, "app-1")).rejects.toThrow(
            "The database this Backup came from is being deleted.",
        );
        expect(mocks.createRestore).not.toHaveBeenCalled();
    });

    it("schedules the Restore only after the safety Backup completed", async () => {
        preparingRestore();

        await databaseRestoreService.continueAfterSafetyBackup("safety-run-1");

        expect(mocks.updateRestore).toHaveBeenCalledWith({
            where: { id: "restore-1" },
            data: { preRestoreArtifactId: "safety-artifact-1" },
        });
        const spec = restoreSpec();
        expectRestorePayload(spec, artifact.id);
        expect(spec.database.sourceName).toBe("appdata");
        expect(mocks.getApp).toHaveBeenCalledBefore(mocks.runCredentials);
        expect(mocks.runCredentials).toHaveBeenCalledWith(artifact.run.policy, "RESTORE", "restore-1", "app-1");
        expect(mocks.decrypt).toHaveBeenCalledWith("encrypted-key");
        expect(mocks.mountForRestore).toHaveBeenCalledWith("app-1", ["citext"]);
        expect(mocks.mountForRestore).toHaveBeenCalledBefore(mocks.startOwn);
        expect(mocks.startOwn).toHaveBeenCalledWith(
            expect.objectContaining({ appId: "app-1", source: "restore-restore-1", placement: "APP", sidecars: [] }),
        );
        expect(mocks.updateRestore).toHaveBeenCalledWith({
            where: { id: "restore-1", status: "PREPARING", taskId: null, attempt: 1 },
            data: expect.objectContaining({ status: "RUNNING", taskId: "task-1" }),
        });
        expect(mocks.cancelTask).not.toHaveBeenCalled();
    });

    it("stops the restore's task when the Restore was cancelled while it started", async () => {
        preparingRestore();
        mocks.updateRestore.mockImplementation(async ({ data }) =>
            data.status === "RUNNING" ? { count: 0 } : { count: 1 },
        );

        await databaseRestoreService.continueAfterSafetyBackup("safety-run-1");

        expect(mocks.cancelTask).toHaveBeenCalledWith("task-1");
    });

    it("fails the Restore, changing nothing, when its task could not start", async () => {
        preparingRestore();
        mocks.startOwn.mockRejectedValue(new Error("no Agent"));

        await expect(databaseRestoreService.continueAfterSafetyBackup("safety-run-1")).rejects.toThrow("no Agent");

        expect(mocks.updateRestore).toHaveBeenCalledWith({
            where: { id: "restore-1", status: { in: ["PREPARING", "RUNNING"] } },
            data: expect.objectContaining({
                status: "FAILED",
                errorCode: "SCHEDULE_FAILED",
                errorMessage: "Couldn't start the restore on your Compute. Nothing was changed. Try again.",
            }),
        });
    });

    it("says no other database changed when a restore into a new database could not start", async () => {
        mocks.findRestore.mockResolvedValueOnce(null);
        mocks.restoreKind.mockResolvedValueOnce({ intoNewDatabase: true });

        await expect(databaseRestoreService.startPrepared("organization-1", "restore-1")).rejects.toThrow(
            "Restore is not ready.",
        );

        expect(mocks.updateRestore).toHaveBeenCalledWith({
            where: { id: "restore-1", status: { in: ["PREPARING", "RUNNING"] } },
            data: expect.objectContaining({
                errorCode: "SCHEDULE_FAILED",
                errorMessage:
                    "Couldn't start the restore: Restore is not ready. The database the Backup came from was not changed. The new database may hold part of the Backup: restore into it again, or delete it.",
            }),
        });
    });

    it("restores a Continuous PostgreSQL Backup into a new image of the database's Volume, to a time or as taken", async () => {
        mocks.findArtifact.mockResolvedValueOnce({ kind: "POSTGRES_PHYSICAL_INCREMENTAL" });
        const targetTime = new Date("2026-12-08T03:00:00Z");
        mocks.startPostgres.mockResolvedValueOnce({ id: "restore-physical-1" });

        await expect(
            databaseRestoreService.start("organization-1", "artifact-1", "app-1", {
                mode: "POINT_IN_TIME",
                targetTime,
            }),
        ).resolves.toEqual({ id: "restore-physical-1" });
        expect(mocks.startPostgres).toHaveBeenCalledWith("organization-1", "artifact-1", "app-1", {
            mode: "POINT_IN_TIME",
            targetTime,
        });
        expect(mocks.startBackup).not.toHaveBeenCalled();
    });

    it("restores other Backups only as they were taken", async () => {
        mocks.findArtifact.mockResolvedValueOnce({ kind: "DATABASE_LOGICAL" });
        await expect(
            databaseRestoreService.start("organization-1", "artifact-1", "app-1", { mode: "LATEST" }),
        ).rejects.toThrow("Point-in-time restore needs continuous PostgreSQL Backups.");
        expect(mocks.startPostgres).not.toHaveBeenCalled();
    });
});

function preparingRestore() {
    mocks.findRestore
        .mockResolvedValueOnce({
            id: "restore-1",
            organizationId: "organization-1",
            status: "PREPARING",
            preRestoreBackupRun: {
                status: "COMPLETED",
                artifact: { id: "safety-artifact-1", completedAt: new Date() },
            },
        })
        .mockResolvedValueOnce({
            id: "restore-1",
            organizationId: "organization-1",
            targetAppId: "app-1",
            status: "PREPARING",
            taskId: null,
            attempt: 1,
            puttingBack: false,
            artifact: { ...restoredArtifact, sourceDatabaseName: "appdata", postgresExtensions: ["citext"] },
        });
}

function restoreSpec() {
    const [{ main }] = mocks.startOwn.mock.calls[0];
    expect(main.bundle.files).toEqual([{ path: "/run/fastploy/spec.json", mode: 0o400, content: expect.any(String) }]);
    return JSON.parse(Buffer.from(main.bundle.files[0].content, "base64").toString());
}

function expectRestorePayload(spec: unknown, artifactId: string) {
    expect(spec).toMatchObject({
        action: "RESTORE",
        organizationId: "organization-1",
        computeId: "compute-1",
        environmentId: "environment-1",
        policyId: "policy-1",
        runId: "restore-1",
        artifactId,
        database: {
            host: "database",
            port: 5432,
            name: "application",
            username: "backup",
            password: "database-secret",
            version: "18",
            sslMode: "disable",
        },
        storage: { bucket: "backups", accessKey: "access" },
    });
}

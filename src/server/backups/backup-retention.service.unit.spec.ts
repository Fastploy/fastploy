const mocks = vi.hoisted(() => ({
    artifactFindMany: vi.fn(),
    artifactUpdate: vi.fn(),
    artifactUpdateMany: vi.fn(),
    decrypt: vi.fn(),
    findPolicy: vi.fn(),
    removeRun: vi.fn(),
    removeWal: vi.fn(),
    queryRaw: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: (fn: (tx: unknown) => unknown) =>
                fn({ $queryRaw: mocks.queryRaw, backupArtifact: { updateMany: mocks.artifactUpdateMany } }),
            backupPolicy: { findFirst: mocks.findPolicy },
            backupArtifact: {
                findMany: mocks.artifactFindMany,
                update: mocks.artifactUpdate,
                updateMany: mocks.artifactUpdateMany,
            },
        },
    },
}));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: mocks.decrypt } };
});
vi.mock("./backup-storage.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./backup-storage.service")>()),
    default: { removeRun: mocks.removeRun, removeWal: mocks.removeWal },
}));

import backupRetentionService from "./backup-retention.service";

describe("BackupRetentionService", () => {
    const expiredId = "f7fb0012-702b-4239-888c-3dc2dd25f36e";
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findPolicy.mockResolvedValue({
            id: "policy-1",
            organizationId: "organization-1",
            computeId: "compute-1",
            environmentId: "environment-1",
            appId: "app-1",
            databaseEngine: "POSTGRESQL",
            storageConnectionId: "storage-1",
            storageConnection: { managed: false },
            encryptedRecoveryKey: "encrypted-key",
            retentionMode: "COUNT",
            retentionCount: 2,
        });
        mocks.artifactFindMany.mockResolvedValue([
            {
                id: "new-1",
                runId: "run-of-new-1",
                objectKey: "new-1",
                completedAt: new Date("2026-07-16T02:00:00Z"),
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
            {
                id: "new-2",
                runId: "run-of-new-2",
                objectKey: "new-2",
                completedAt: new Date("2026-07-15T02:00:00Z"),
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
            {
                id: expiredId,
                runId: `run-of-${expiredId}`,
                objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
                completedAt: new Date("2026-07-14T02:00:00Z"),
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
        ]);
        mocks.artifactUpdateMany.mockResolvedValue({ count: 1 });
        mocks.queryRaw.mockResolvedValue([{ inUse: false }]);
        mocks.decrypt.mockReturnValue("recovery-key");
        mocks.removeRun.mockResolvedValue(undefined);
        mocks.removeWal.mockResolvedValue(0);
    });

    it("keeps newest recovery points and deletes only expired inactive artifacts", async () => {
        await backupRetentionService.enforce("policy-1");

        expect(mocks.artifactUpdateMany).toHaveBeenCalledOnce();
        expect(mocks.removeRun).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ id: "policy-1" }),
            `run-of-${expiredId}`,
        );
        expect(mocks.artifactUpdate).toHaveBeenCalledBefore(mocks.removeRun);
        expect(mocks.artifactUpdate).toHaveBeenLastCalledWith({
            where: { id: expiredId },
            data: { deletedAt: expect.any(Date), deletionStatus: "COMPLETED", deletionError: null },
        });
        expect(mocks.removeWal).not.toHaveBeenCalled();
    });

    it.each(["restoreRuns", "safetyForRestores", "verifications"] as const)(
        "keeps an expired Backup and its ancestors while one of its %s needs it",
        async (use) => {
            const artifacts = await mocks.artifactFindMany();
            artifacts[2]._count[use] = 1;
            const active = ["PREPARING", "PENDING", "RUNNING", "FINALIZING", "CANCELLING"];
            const emptied = { databaseEmptied: true, targetAppId: { not: null } };
            const inNeed = { where: { OR: [{ status: { in: active } }, emptied] } };
            artifacts[2].parentArtifactId = "a7fb0012-702b-4239-888c-3dc2dd25f36e";
            artifacts.push({
                id: "a7fb0012-702b-4239-888c-3dc2dd25f36e",
                runId: "run-of-a7fb0012-702b-4239-888c-3dc2dd25f36e",
                objectKey: "organizations/organization-1/backup-policies/policy-1/runs/parent/artifact.data",
                completedAt: new Date("2026-07-13T02:00:00Z"),
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            });
            mocks.artifactFindMany.mockClear();
            await backupRetentionService.enforce("policy-1");
            expect(mocks.artifactFindMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    include: {
                        _count: {
                            select: {
                                restoreRuns: inNeed,
                                safetyForRestores: inNeed,
                                verifications: { where: { activeKey: { not: null } } },
                            },
                        },
                    },
                }),
            );
            expect(mocks.removeRun).not.toHaveBeenCalled();
            expect(mocks.artifactUpdateMany).not.toHaveBeenCalled();
        },
    );

    it("does not claim a Backup that a Restore or verification took after retention looked", async () => {
        mocks.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ inUse: true }]);

        await backupRetentionService.enforce("policy-1");

        const [lock, usage] = mocks.queryRaw.mock.calls.map(([sql, ...values]) => ({ sql: sql.join("?"), values }));
        expect(lock.sql).toContain("FOR UPDATE");
        expect(lock.values).toEqual([expiredId]);
        expect(usage.sql).toContain('"RestoreRun"');
        expect(usage.sql).toContain('"BackupVerification"');
        expect(mocks.artifactUpdateMany).not.toHaveBeenCalled();
        expect(mocks.removeRun).not.toHaveBeenCalled();
    });

    it("keeps a Backup its storage could not delete, and the next retention retries it", async () => {
        mocks.removeRun.mockRejectedValueOnce(new Error("storage unreachable"));
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => log.mockRestore());

        await backupRetentionService.enforce("policy-1");
        expect(mocks.artifactUpdate).toHaveBeenLastCalledWith({
            where: { id: expiredId },
            data: {
                deletionStatus: "FAILED",
                deletionError: "Couldn't delete the expired Backup from its storage. Fastploy retries it.",
            },
        });

        await backupRetentionService.enforce("policy-1");
        expect(mocks.artifactUpdateMany).toHaveBeenCalledTimes(2);
        expect(mocks.removeRun).toHaveBeenCalledTimes(2);
        expect(mocks.artifactUpdate).toHaveBeenLastCalledWith({
            where: { id: expiredId },
            data: { deletedAt: expect.any(Date), deletionStatus: "COMPLETED", deletionError: null },
        });
    });

    it("enforces time-based retention through the same protected deletion path", async () => {
        mocks.findPolicy.mockResolvedValue({
            id: "policy-1",
            organizationId: "organization-1",
            computeId: "compute-1",
            environmentId: "environment-1",
            appId: "app-1",
            databaseEngine: "POSTGRESQL",
            storageConnectionId: "storage-1",
            storageConnection: { managed: false },
            encryptedRecoveryKey: "encrypted-key",
            retentionMode: "TIME",
            retentionDays: 1,
        });
        mocks.artifactFindMany.mockResolvedValue([
            {
                id: "newest",
                runId: "run-of-newest",
                objectKey: "newest",
                completedAt: new Date(),
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
            {
                id: expiredId,
                runId: `run-of-${expiredId}`,
                objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
                completedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000),
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
        ]);

        await backupRetentionService.enforce("policy-1");

        expect(mocks.artifactUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: expiredId }) }),
        );
    });

    it("deletes expired Volume Backups through the same protected deletion path", async () => {
        mocks.findPolicy.mockResolvedValue({
            id: "policy-1",
            organizationId: "organization-1",
            computeId: "compute-1",
            environmentId: "environment-1",
            appId: "app-1",
            kind: "VOLUME",
            volumeId: "volume-1",
            databaseEngine: null,
            storageConnectionId: "storage-1",
            storageConnection: { managed: true },
            encryptedRecoveryKey: "encrypted-key",
            retentionMode: "TIME",
            retentionDays: 7,
        });
        mocks.artifactFindMany.mockResolvedValue([
            {
                id: "newest",
                runId: "run-of-newest",
                objectKey: "newest",
                completedAt: new Date(),
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
            {
                id: expiredId,
                runId: `run-of-${expiredId}`,
                objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/volume.data",
                completedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000),
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
        ]);

        await backupRetentionService.enforce("policy-1");

        expect(mocks.artifactUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: expiredId }) }),
        );
        expect(mocks.artifactUpdateMany).not.toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: "newest" }) }),
        );
    });

    it("retains WAL from the oldest surviving physical recovery point", async () => {
        mocks.findPolicy.mockResolvedValue({
            id: "policy-1",
            kind: "POSTGRES_PHYSICAL",
            organizationId: "organization-1",
            computeId: "compute-1",
            environmentId: "environment-1",
            appId: "app-1",
            databaseEngine: "POSTGRESQL",
            storageConnectionId: "storage-1",
            storageConnection: { managed: false },
            encryptedRecoveryKey: "encrypted-key",
            retentionMode: "COUNT",
            retentionCount: 1,
        });
        const planned = [
            {
                id: "surviving",
                runId: "run-of-surviving",
                objectKey: "surviving",
                completedAt: new Date("2026-07-16T02:00:00Z"),
                walGeneration: 1,
                timelineId: "1",
                walStart: "0/5000000",
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
            {
                id: expiredId,
                runId: `run-of-${expiredId}`,
                objectKey: "expired",
                completedAt: new Date("2026-07-15T02:00:00Z"),
                walGeneration: 1,
                timelineId: "1",
                walStart: "0/3000000",
                _count: { restoreRuns: 0, safetyForRestores: 0, verifications: 0 },
            },
        ];
        mocks.artifactFindMany.mockResolvedValueOnce(planned).mockResolvedValue([planned[0]]);
        await backupRetentionService.enforce("policy-1");

        expect(mocks.removeWal).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ id: "policy-1" }),
            "recovery-key",
            [{ generation: 1, timelineId: "1", lsn: "0/5000000" }],
        );
    });

    it("deletes expired Backups in Fastploy Backups through the same worker path", async () => {
        const policy = await mocks.findPolicy();
        mocks.findPolicy.mockResolvedValue({ ...policy, storageConnection: { managed: true } });

        await backupRetentionService.enforce("policy-1");

        expect(mocks.removeRun).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ storageConnection: { managed: true } }),
            `run-of-${expiredId}`,
        );
    });

    it("keeps all WAL when a surviving physical Backup lacks its recovery point", async () => {
        const policy = await mocks.findPolicy();
        mocks.findPolicy.mockResolvedValue({ ...policy, kind: "POSTGRES_PHYSICAL" });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());
        await backupRetentionService.enforce("policy-1");
        expect(mocks.removeRun).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("metadata"), "policy-1");
        expect(mocks.removeWal).not.toHaveBeenCalled();
    });

    it("leaves the WAL alone when no physical Backup was deleted", async () => {
        const policy = await mocks.findPolicy();
        mocks.findPolicy.mockResolvedValue({ ...policy, kind: "POSTGRES_PHYSICAL" });
        mocks.removeRun.mockRejectedValue(new Error("storage unreachable"));
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => log.mockRestore());

        await backupRetentionService.enforce("policy-1");

        expect(mocks.removeWal).not.toHaveBeenCalled();
    });
});

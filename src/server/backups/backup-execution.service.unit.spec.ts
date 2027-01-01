const mocks = vi.hoisted(() => ({
    startOwn: vi.fn(),
    cancelTask: vi.fn(),
    runCredentials: vi.fn(),
    deploymentFindFirst: vi.fn(),
    runFindUnique: vi.fn(),
    decrypt: vi.fn().mockReturnValue("recovery-key"),
    getDatabase: vi.fn(),
    getPolicy: vi.fn(),
    holdsData: vi.fn(),
    eligible: vi.fn(),
    artifactFindFirst: vi.fn(),
    artifactCount: vi.fn(),
    runFindFirst: vi.fn(),
    runCreate: vi.fn(),
    runUpdateMany: vi.fn(),
    usage: vi.fn(),
    available: vi.fn(),
    enforceRetention: vi.fn(),
    volumeManual: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: (work: (tx: unknown) => unknown) =>
                work({
                    $executeRaw: vi.fn(),
                    backupPolicy: { count: mocks.eligible },
                    backupRun: { create: mocks.runCreate },
                }),
            backupPolicy: { findFirst: mocks.getPolicy, count: mocks.holdsData },
            backupArtifact: { count: mocks.artifactCount, findFirst: mocks.artifactFindFirst },
            backupRun: {
                create: mocks.runCreate,
                findFirst: mocks.runFindFirst,
                findUniqueOrThrow: mocks.runFindUnique,
                updateMany: mocks.runUpdateMany,
            },
            appDeployment: { findFirst: mocks.deploymentFindFirst },
        },
    },
}));
vi.mock("../runtime/task.service", () => ({ default: { startOwn: mocks.startOwn, cancel: mocks.cancelTask } }));
vi.mock("./backup-storage.service", () => ({ default: { runCredentials: mocks.runCredentials } }));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: mocks.decrypt } };
});
vi.mock("../apps/app-template.utils", () => ({ AppTemplateUtils: { getDatabaseModelFromApp: mocks.getDatabase } }));
vi.mock("../connections/fastploy-backups.service", () => ({
    default: { usage: mocks.usage, available: mocks.available },
}));
vi.mock("./backup-retention.service", () => ({ default: { enforce: mocks.enforceRetention } }));
vi.mock("./volume-backup.service", () => ({ default: { startManual: mocks.volumeManual } }));

import backupExecutionService from "./backup-execution.service";
import { SCHEDULE_HOLDS_DATA } from "./backup-policy.utils";

describe("BackupExecutionService", () => {
    const originalImage = process.env.FP_BACKUP_RUNNER_IMAGE;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.startOwn.mockResolvedValue({ id: "t-1" });
        mocks.deploymentFindFirst.mockResolvedValue({ postgresExtensions: ["citext"] });
        mocks.runFindFirst.mockResolvedValue(null);
        mocks.runUpdateMany.mockResolvedValue({ count: 1 });
        mocks.artifactFindFirst.mockResolvedValue(null);
        mocks.artifactCount.mockResolvedValue(0);
        mocks.holdsData.mockResolvedValue(1);
        mocks.eligible.mockResolvedValue(1);
        mocks.usage.mockResolvedValue({ usedBytes: 0, allowanceBytes: 10 * 1024 ** 3 });
        mocks.available.mockReturnValue(true);
        mocks.enforceRetention.mockResolvedValue(undefined);
        process.env.FP_BACKUP_RUNNER_IMAGE = `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`;
        mocks.getPolicy.mockResolvedValue({
            id: "policy-1",
            appId: "app-1",
            computeId: "compute-1",
            environmentId: "environment-1",
            organizationId: "organization-1",
            projectId: "project-1",
            databaseEngine: "POSTGRESQL",
            databaseVersion: "18",
            enabled: true,
            encryptedRecoveryKey: "encrypted-recovery-key",
            kind: "DATABASE_LOGICAL",
            storageConnectionId: "storage-1",
            storageConnection: { managed: false },
            app: {
                id: "app-1",
                appType: "POSTGRES",
                encryptedVariables: null,
                environment: { computeId: "compute-1" },
                environmentId: "environment-1",
                projectId: "project-1",
                project: { organizationId: "organization-1" },
            },
        });
        mocks.getDatabase.mockReturnValue({
            databaseName: "application",
            hostname: "svc-app-1",
            password: "database-secret",
            port: 5432,
            username: "backup",
        });
        mocks.runCredentials.mockResolvedValue({
            endpoint: "https://storage.example.com",
            region: "auto",
            bucket: "backups",
            accessKey: "access-key",
            secretKey: "storage-secret",
            usePathStyle: true,
            skipTlsVerify: false,
        });
        mocks.runCreate.mockImplementation(async ({ data }) => {
            const created = {
                id: data.id,
                organizationId: data.organizationId,
                policyId: data.policyId,
                startedAt: null,
                artifact: { ...data.artifact.create, parentArtifact: null },
            };
            mocks.runFindUnique.mockResolvedValue(created);
            return created;
        });
    });

    afterEach(() => {
        if (originalImage === undefined) delete process.env.FP_BACKUP_RUNNER_IMAGE;
        else process.env.FP_BACKUP_RUNNER_IMAGE = originalImage;
    });

    const runnerSpec = (call = 0) => {
        const { main } = mocks.startOwn.mock.calls[call][0];
        return JSON.parse(Buffer.from(main.bundle.files[0].content, "base64").toString());
    };

    it("runs the Backup as a task of the runner on the database's Server, its spec sealed with a run-only credential", async () => {
        const run = await backupExecutionService.startManual("organization-1", "policy-1");

        expect(mocks.getPolicy).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "policy-1", organizationId: "organization-1", deletedAt: null } }),
        );
        expect(mocks.getDatabase).toHaveBeenCalledWith(expect.objectContaining({ id: "app-1", variables: {} }));
        expect(mocks.runCredentials).toHaveBeenCalledWith(
            expect.objectContaining({ id: "policy-1" }),
            "BACKUP",
            run.id,
            "app-1",
        );
        expect(mocks.startOwn).toHaveBeenCalledWith(
            expect.objectContaining({
                appId: "app-1",
                source: `backup-${run.id}-1`,
                placement: "APP",
                needs: [],
                sidecars: [],
                timeoutSeconds: 86_400,
            }),
        );
        const { main } = mocks.startOwn.mock.calls[0][0];
        expect(main.spec).toMatchObject({
            image: process.env.FP_BACKUP_RUNNER_IMAGE,
            args: ["--spec", "/run/fastploy/spec.json"],
            user: { uid: 65_532, gid: 65_532 },
            volumes: [],
        });
        expect(main.bundle.files).toEqual([
            { path: "/run/fastploy/spec.json", mode: 0o400, content: expect.any(String) },
        ]);
        const spec = runnerSpec();
        expect(spec).toMatchObject({ action: "BACKUP", runId: run.id, recoveryKey: "recovery-key" });
        expect(spec.database.password).toBe("database-secret");
        expect(spec.storage.secretKey).toBe("storage-secret");
        expect(spec.objectKey).toBe(
            `organizations/organization-1/backup-policies/policy-1/runs/${run.id}/artifact.data`,
        );
        expect(mocks.runUpdateMany).toHaveBeenCalledWith({
            where: { id: run.id, status: { in: ["PENDING", "RUNNING"] } },
            data: { status: "RUNNING", startedAt: expect.any(Date), taskId: "t-1", attemptCount: 1 },
        });
    });

    it("records the reservation, with the extensions the database's Deployment mounted, before anything runs", async () => {
        await backupExecutionService.startManual("organization-1", "policy-1");

        expect(mocks.runCreate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    activeKey: "policy-1",
                    status: "PENDING",
                    artifact: { create: expect.objectContaining({ postgresExtensions: ["citext"] }) },
                }),
            }),
        );
        expect(mocks.runCreate).toHaveBeenCalledBefore(mocks.startOwn);
    });

    it("cancels the task of a run cancelled or recovered while it was being started", async () => {
        mocks.runUpdateMany.mockResolvedValueOnce({ count: 0 });

        await expect(backupExecutionService.startManual("organization-1", "policy-1")).rejects.toThrow(
            "This Backup was stopped before it started.",
        );
        expect(mocks.cancelTask).toHaveBeenCalledWith("t-1");
        expect(mocks.runUpdateMany).toHaveBeenLastCalledWith({
            where: { id: expect.any(String), status: { in: ["PENDING", "RUNNING"] } },
            data: expect.objectContaining({ status: "FAILED", activeKey: null }),
        });
    });

    it("fails the run with the reason no Server can run it", async () => {
        const { ServiceException } = await import("@/shared/model/service.exception.model");
        mocks.startOwn.mockRejectedValueOnce(new ServiceException("No Server of this Compute can run it now."));

        await expect(backupExecutionService.startManual("organization-1", "policy-1")).rejects.toThrow(
            "No Server of this Compute can run it now.",
        );
        expect(mocks.runUpdateMany).toHaveBeenLastCalledWith({
            where: { id: expect.any(String), status: { in: ["PENDING", "RUNNING"] } },
            data: expect.objectContaining({
                status: "FAILED",
                errorCode: "SCHEDULE_FAILED",
                errorMessage: "No Server of this Compute can run it now.",
            }),
        });
    });

    it("backs up nothing of a database that never ran, and records no failed run", async () => {
        mocks.holdsData.mockResolvedValue(0);

        for (const start of [
            () => backupExecutionService.startManual("organization-1", "policy-1"),
            () => backupExecutionService.startScheduled("organization-1", "policy-1", new Date()),
            () => backupExecutionService.startSafety("organization-1", "policy-1"),
        ])
            await expect(start()).rejects.toThrow(
                "This database has not run yet, so it holds nothing to back up. Deploy it first.",
            );
        expect(mocks.holdsData).toHaveBeenCalledWith({ where: { id: "policy-1", ...SCHEDULE_HOLDS_DATA } });
        expect(mocks.runCreate).not.toHaveBeenCalled();
        expect(mocks.startOwn).not.toHaveBeenCalled();
    });

    it("does not create a run when the runner image is not configured", async () => {
        delete process.env.FP_BACKUP_RUNNER_IMAGE;

        await expect(backupExecutionService.startManual("organization-1", "policy-1")).rejects.toThrow(
            "Backups are unavailable right now.",
        );
        expect(mocks.runCreate).not.toHaveBeenCalled();
    });

    it("creates the first physical PostgreSQL run as a FULL with a native manifest", async () => {
        mocks.getPolicy.mockResolvedValueOnce({
            ...(await mocks.getPolicy()),
            kind: "POSTGRES_PHYSICAL",
        });

        await backupExecutionService.startManual("organization-1", "policy-1");

        const spec = runnerSpec();
        expect(spec.action).toBe("PHYSICAL_BACKUP");
        expect(spec.sourceIdentityFingerprint).toMatch(/^[a-f0-9]{64}$/);
        expect(spec.physical).toEqual({
            type: "FULL",
            slotName: "fp_base_policy1",
            walSlotName: "fp_wal_policy1",
            manifestObjectKey: `${spec.objectKey}.pg-manifest`,
        });
        expect(mocks.runCreate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    artifact: {
                        create: expect.objectContaining({
                            kind: "POSTGRES_PHYSICAL_FULL",
                            sourceIdentityFingerprint: spec.sourceIdentityFingerprint,
                        }),
                    },
                }),
            }),
        );
    });

    it("continues the chain of the policy's WAL generation, reading the parent with a read-only credential", async () => {
        mocks.getPolicy.mockResolvedValueOnce({
            ...(await mocks.getPolicy()),
            kind: "POSTGRES_PHYSICAL",
            walGeneration: 3,
        });
        mocks.artifactFindFirst
            .mockResolvedValueOnce({
                id: "22222222-2222-4222-8222-222222222222",
                objectKey: "latest.data",
                completedAt: new Date(Date.now() - 60_000),
            })
            .mockResolvedValueOnce({ completedAt: new Date(Date.now() - 120_000) });
        mocks.artifactCount.mockResolvedValueOnce(1);
        mocks.runCreate.mockImplementationOnce(async ({ data }) => {
            const parentArtifact = { id: "22222222-2222-4222-8222-222222222222", objectKey: "latest.data" };
            const created = { ...data, startedAt: null, artifact: { ...data.artifact.create, parentArtifact } };
            mocks.runFindUnique.mockResolvedValue(created);
            return created;
        });

        await backupExecutionService.startManual("organization-1", "policy-1");

        for (const [query] of mocks.artifactFindFirst.mock.calls)
            expect(query.where).toMatchObject({ walGeneration: 3, run: { policyId: "policy-1" } });
        expect(mocks.runCreate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    artifact: {
                        create: expect.objectContaining({
                            kind: "POSTGRES_PHYSICAL_INCREMENTAL",
                            parentArtifactId: "22222222-2222-4222-8222-222222222222",
                            walGeneration: 3,
                        }),
                    },
                }),
            }),
        );
        const spec = runnerSpec();
        expect(spec.physical).toMatchObject({
            type: "INCREMENTAL",
            parentArtifactId: "22222222-2222-4222-8222-222222222222",
            parentManifestObjectKey: "latest.data.pg-manifest",
            parentStorage: expect.objectContaining({ bucket: expect.any(String) }),
        });
        expect(mocks.runCredentials).toHaveBeenCalledWith(expect.anything(), "RESTORE", expect.any(String), "app-1");
    });

    // A restore, a PostgreSQL upgrade and its Undo each start a WAL generation.
    it("starts a generation's chain with a full Backup", async () => {
        mocks.getPolicy.mockResolvedValueOnce({
            ...(await mocks.getPolicy()),
            kind: "POSTGRES_PHYSICAL",
            walGeneration: 2,
        });
        mocks.artifactFindFirst.mockResolvedValue(null);

        await backupExecutionService.startManual("organization-1", "policy-1");

        expect(runnerSpec().physical).toMatchObject({ type: "FULL" });
        expect(runnerSpec().physical.parentStorage).toBeUndefined();
        expect(mocks.runCredentials).not.toHaveBeenCalledWith(
            expect.anything(),
            "RESTORE",
            expect.any(String),
            expect.any(String),
        );
    });

    it("checks the database again under the Stop lock and leaves the slot open until ready", async () => {
        mocks.eligible.mockResolvedValueOnce(0);
        const slot = new Date("2026-07-18T02:00:00Z");
        await expect(
            backupExecutionService.startScheduled("organization-1", "policy-1", slot),
        ).resolves.toBeUndefined();
        expect(mocks.runCreate).not.toHaveBeenCalled();
        expect(mocks.eligible).toHaveBeenCalledWith({
            where: expect.objectContaining({
                app: {
                    desiredState: "RUNNING",
                    stackMemberships: { none: { stack: { lifecycleStatus: "STOPPING" } } },
                    replicaRows: { some: { role: "APP", desiredState: "RUN", ready: true } },
                },
            }),
        });
        await backupExecutionService.startScheduled("organization-1", "policy-1", slot);
        expect(mocks.runCreate).toHaveBeenCalledOnce();
    });

    it("coalesces a duplicate scheduled run without hiding the manual conflict", async () => {
        mocks.runCreate.mockRejectedValue({ code: "P2002" });

        await expect(
            backupExecutionService.startScheduled("organization-1", "policy-1", new Date("2026-07-18T02:00:00Z")),
        ).resolves.toBeUndefined();
        await expect(backupExecutionService.startManual("organization-1", "policy-1")).rejects.toThrow(
            "A Backup is already running for this schedule.",
        );
    });

    describe("on a full Fastploy Backups", () => {
        const full = { usedBytes: 11 * 1024 ** 3, allowanceBytes: 10 * 1024 ** 3 };
        const message =
            "Fastploy Backups is full: 11 GB of 10 GB used. Keep fewer Backups, or back up to your own Storage Connection.";

        beforeEach(async () => {
            const policy = await mocks.getPolicy();
            mocks.getPolicy.mockResolvedValue({ ...policy, storageConnection: { managed: true } });
            mocks.usage.mockResolvedValue(full);
        });

        it("records a refused scheduled Backup, so its Alert opens, after retention had a chance to free space", async () => {
            const slot = new Date("2026-10-01T03:00:00Z");
            mocks.runCreate.mockResolvedValue({ id: "refused" });
            await expect(backupExecutionService.startScheduled("organization-1", "policy-1", slot)).rejects.toThrow(
                message,
            );
            expect(mocks.enforceRetention).toHaveBeenCalledWith("policy-1");
            expect(mocks.runCreate).toHaveBeenCalledTimes(1);
            expect(mocks.runCreate).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    policyId: "policy-1",
                    trigger: "SCHEDULED",
                    scheduleSlot: slot,
                    status: "FAILED",
                    errorCode: "STORAGE_FULL",
                    errorMessage: message,
                }),
            });
            expect(mocks.startOwn).not.toHaveBeenCalled();
        });

        it("refuses a manual Backup without recording it", async () => {
            await expect(backupExecutionService.startManual("organization-1", "policy-1")).rejects.toThrow(message);
            expect(mocks.runCreate).not.toHaveBeenCalled();
        });

        it("still refuses when retention cannot run", async () => {
            mocks.enforceRetention.mockRejectedValueOnce(new Error("compute unavailable"));
            const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
            onTestFinished(() => log.mockRestore());
            await expect(backupExecutionService.startManual("organization-1", "policy-1")).rejects.toThrow(message);
        });

        it("still takes the Backup a Restore needs first", async () => {
            await backupExecutionService.startSafety("organization-1", "policy-1");
            expect(mocks.usage).not.toHaveBeenCalled();
            expect(mocks.startOwn).toHaveBeenCalledTimes(1);
        });

        it("backs up while there is room, with a key that reaches only the new run", async () => {
            mocks.usage.mockResolvedValue({ usedBytes: full.allowanceBytes - 1, allowanceBytes: full.allowanceBytes });
            const run = await backupExecutionService.startManual("organization-1", "policy-1");
            expect(mocks.startOwn).toHaveBeenCalledTimes(1);
            expect(mocks.runCredentials).toHaveBeenCalledWith(expect.anything(), "BACKUP", run.id, "app-1");
        });

        it("refuses, and records a scheduled refusal, while Fastploy Backups is switched off", async () => {
            mocks.available.mockReturnValue(false);
            mocks.runCreate.mockResolvedValue({ id: "refused" });
            const off =
                "Fastploy Backups is switched off on this installation. Back up to your own Storage Connection.";
            await expect(
                backupExecutionService.startScheduled("organization-1", "policy-1", new Date("2026-10-01T03:00:00Z")),
            ).rejects.toThrow(off);
            expect(mocks.runCreate).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    status: "FAILED",
                    errorCode: "STORAGE_UNAVAILABLE",
                    errorMessage: off,
                }),
            });
            expect(mocks.usage).not.toHaveBeenCalled();
        });
    });

    it("leaves an own bucket's space to its owner", async () => {
        mocks.usage.mockResolvedValue({ usedBytes: 99 * 1024 ** 3, allowanceBytes: 10 * 1024 ** 3 });
        await backupExecutionService.startManual("organization-1", "policy-1");
        expect(mocks.usage).not.toHaveBeenCalled();
        expect(mocks.startOwn).toHaveBeenCalledTimes(1);
    });
});

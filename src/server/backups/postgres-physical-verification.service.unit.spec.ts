const mocks = vi.hoisted(() => ({
    policy: vi.fn(),
    newest: vi.fn(),
    chain: vi.fn(),
    app: vi.fn(),
    credentials: vi.fn(),
    create: vi.fn(),
    markRunning: vi.fn(),
    markScheduleFailed: vi.fn(),
    startOwn: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: { client: { backupPolicy: { findFirst: mocks.policy }, backupArtifact: { findFirst: mocks.newest } } },
}));
vi.mock("./postgres-physical-chain.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./postgres-physical-chain.service")>();
    actual.default.resolve = mocks.chain;
    return actual;
});
vi.mock("../apps/app.service", () => ({ default: { getExtendedForExecution: mocks.app } }));
vi.mock("./backup-storage.service", () => ({ default: { runCredentials: mocks.credentials } }));
vi.mock("../runtime/task.service", () => ({ default: { startOwn: mocks.startOwn } }));
vi.mock("../utils/crypto.utils", () => ({ CryptoUtils: { decrypt: (value: string) => value } }));
vi.mock("./backup-verification-lifecycle.service", () => ({
    default: { create: mocks.create, markRunning: mocks.markRunning, markScheduleFailed: mocks.markScheduleFailed },
}));

import service from "./postgres-physical-verification.service";

const runnerSpec = () => {
    const [{ content }] = mocks.startOwn.mock.calls[0][0].main.bundle.files;
    return JSON.parse(Buffer.from(content, "base64").toString());
};

describe("Continuous PostgreSQL Test restores", () => {
    const artifactId = "11111111-1111-4111-8111-111111111111";
    const full = {
        id: artifactId,
        kind: "POSTGRES_PHYSICAL_FULL",
        objectKey: "full-object",
        codec: "ZSTD",
        timelineId: "1",
        walEnd: "0/100",
        walGeneration: 3,
        completedAt: new Date("2026-01-01"),
        run: { policyId: "policy" },
    };
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `runner@sha256:${"a".repeat(64)}`);
        mocks.policy.mockResolvedValue({
            id: "policy",
            computeId: "compute",
            appId: "app",
            environmentId: "environment",
            databaseVersion: "18",
            encryptedRecoveryKey: "recovery-key",
        });
        mocks.chain.mockResolvedValue([full]);
        mocks.newest.mockResolvedValue({ id: artifactId });
        mocks.app.mockResolvedValue({
            id: "app",
            appType: "POSTGRES",
            variables: { POSTGRES_DB: "application", POSTGRES_USER: "user", POSTGRES_PASSWORD: "private-password" },
            appPorts: [{ port: 5432 }],
        });
        mocks.credentials.mockResolvedValue({
            endpoint: "https://storage.test",
            region: "auto",
            bucket: "backups",
            accessKey: "read",
            secretKey: "read",
            usePathStyle: true,
            skipTlsVerify: false,
        });
        mocks.create.mockImplementation(async (id) => ({ id }));
        mocks.startOwn.mockResolvedValue({ id: "task-1" });
    });
    afterEach(() => vi.unstubAllEnvs());

    it.each<{ trigger: "MANUAL" | "AFTER_BACKUP" | "SCHEDULED"; includeWal: boolean }>([
        { trigger: "MANUAL", includeWal: true },
        { trigger: "AFTER_BACKUP", includeWal: true },
        { trigger: "SCHEDULED", includeWal: true },
    ])("runs a $trigger Test restore as a runner task on any Server", async ({ trigger, includeWal }) => {
        const verification = await service.start("organization", artifactId, { trigger });
        expect(mocks.create).toHaveBeenCalledBefore(mocks.startOwn);
        expect(mocks.markRunning).toHaveBeenCalledWith(verification.id, "task-1");
        const task = mocks.startOwn.mock.calls[0][0];
        expect(task).toMatchObject({ appId: "app", placement: "ANY", needs: [], sidecars: [] });
        const spec = runnerSpec();
        expect(spec).toMatchObject({
            action: "PHYSICAL_RESTORE",
            runId: verification.id,
            artifactId,
            database: { name: "application", version: "18" },
            physicalRestore: { includeWal, verify: true, ownerUid: 65_532, ownerGid: 65_532 },
        });
        expect(spec.volume).toBeUndefined();
        expect(mocks.credentials).toHaveBeenCalledWith(
            expect.objectContaining({ id: "policy" }),
            "RESTORE",
            verification.id,
            "app",
        );
        expect(spec.physicalRestore.walObjectPrefix).toBe(
            includeWal ? "organizations/organization/backup-policies/policy/runs/wal/3" : undefined,
        );
    });

    it("replays the WAL only from the schedule's newest Backup, which it reaches the end of", async () => {
        mocks.newest.mockResolvedValue({ id: "22222222-2222-4222-8222-222222222222" });
        await service.start("organization", artifactId, { trigger: "MANUAL" });
        expect(runnerSpec().physicalRestore.includeWal).toBe(false);
        expect(mocks.newest).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    completedAt: { not: null },
                    deletedAt: null,
                    run: { policyId: "policy", status: "COMPLETED" },
                },
                orderBy: { completedAt: "desc" },
            }),
        );
    });

    it("tests a Backup taken before WAL generations without its WAL", async () => {
        mocks.chain.mockResolvedValue([{ ...full, walGeneration: null }]);
        await service.start("organization", artifactId, { trigger: "SCHEDULED" });
        const spec = runnerSpec();
        expect(spec.physicalRestore.includeWal).toBe(false);
    });

    it("records why a Test restore couldn't start", async () => {
        mocks.policy.mockResolvedValue(null);
        await expect(service.start("organization", artifactId)).rejects.toThrow("This Backup is no longer available.");
        expect(mocks.markScheduleFailed).toHaveBeenCalledWith(
            expect.any(String),
            "This Backup is no longer available.",
        );
        expect(mocks.startOwn).not.toHaveBeenCalled();
    });
});

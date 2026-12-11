const mocks = vi.hoisted(() => ({
    policy: vi.fn(),
    newest: vi.fn(),
    chain: vi.fn(),
    app: vi.fn(),
    credentials: vi.fn(),
    walBytesAfter: vi.fn(),
    dataVolume: vi.fn(),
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
vi.mock("./backup-storage.service", () => ({
    default: { runCredentials: mocks.credentials, walBytesAfter: mocks.walBytesAfter },
}));
vi.mock("../runtime/volume.service", () => ({ default: { dataVolumeOf: mocks.dataVolume } }));
vi.mock("../utils/crypto.utils", () => ({ CryptoUtils: { decrypt: (value: string) => value } }));

import service from "./postgres-physical-verification.service";
import type { TestRestore } from "./test-restore.utils";

const GIB = 1024 ** 3;
const runnerOf = async (test: TestRestore) => {
    const { main, sidecars } = await service.containers(test, "throwaway-1");
    return { main, sidecars, spec: JSON.parse(Buffer.from(main.bundle.files[0].content, "base64").toString()) };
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
        rawSizeBytes: BigInt(10 * GIB),
        fileBytes: BigInt(10 * GIB),
        run: { policyId: "policy" },
    };
    const test = {
        id: "verification-1",
        artifactId,
        artifact: { run: { organizationId: "organization" } },
    } as unknown as TestRestore;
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
        mocks.walBytesAfter.mockResolvedValue(GIB);
        mocks.dataVolume.mockResolvedValue({ imageBytes: 50 * GIB });
    });
    afterEach(() => vi.unstubAllEnvs());

    it("needs room for the chain and the WAL it replays", async () => {
        const { neededBytes, needs } = await service.plan(test);
        expect(neededBytes).toBeCloseTo((12 * 1.05 + 0.25) * GIB, -7);
        expect(needs).toEqual([]);
        expect(mocks.walBytesAfter).toHaveBeenCalledWith(expect.objectContaining({ id: "policy" }), full);

        mocks.newest.mockResolvedValue({ id: "22222222-2222-4222-8222-222222222222" });
        expect((await service.plan(test)).neededBytes).toBe(10.75 * GIB);
        expect(mocks.walBytesAfter).toHaveBeenCalledOnce();
    });

    it("recovers the database in the throwaway Volume, as a restore recovers one in its new Volume", async () => {
        const { main, sidecars, spec } = await runnerOf(test);

        expect(sidecars).toEqual([]);
        expect(main.spec.volumes).toEqual([
            { volume: "throwaway-1", path: "/fastploy/volume", readOnly: false, snapshot: null },
        ]);
        expect(spec).toMatchObject({
            action: "PHYSICAL_RESTORE",
            runId: "verification-1",
            artifactId,
            database: { name: "application", version: "18" },
            volume: { path: "/fastploy/volume" },
            physicalRestore: {
                includeWal: true,
                walObjectPrefix: "organizations/organization/backup-policies/policy/runs/wal/3",
                verify: true,
                ownerUid: 65_532,
                ownerGid: 65_532,
            },
        });
        expect(mocks.credentials).toHaveBeenCalledWith(
            expect.objectContaining({ id: "policy" }),
            "RESTORE",
            "verification-1",
            "app",
        );
    });

    it("replays the WAL only from the schedule's newest Backup, which it reaches the end of", async () => {
        mocks.newest.mockResolvedValue({ id: "22222222-2222-4222-8222-222222222222" });
        expect((await runnerOf(test)).spec.physicalRestore.includeWal).toBe(false);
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
        expect((await runnerOf(test)).spec.physicalRestore.includeWal).toBe(false);
    });

    it("refuses a Backup whose schedule is gone", async () => {
        mocks.policy.mockResolvedValue(null);
        await expect(service.plan(test)).rejects.toThrow("This Backup is no longer available.");
    });
});

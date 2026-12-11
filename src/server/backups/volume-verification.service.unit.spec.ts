const mocks = vi.hoisted(() => ({ findVolume: vi.fn(), runCredentials: vi.fn() }));

vi.mock("../adapters/db.client", () => ({
    default: { client: { appVolume: { findUnique: mocks.findVolume } } },
}));
vi.mock("./backup-storage.service", () => ({ default: { runCredentials: mocks.runCredentials } }));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: () => "recovery-key" } };
});

import type { TestRestore } from "./test-restore.utils";
import volumeVerificationService from "./volume-verification.service";

const GIB = 1024 ** 3;
const artifactId = "f7fb0012-702b-4239-888c-3dc2dd25f36e";
const storage = {
    endpoint: "https://storage.example",
    region: "auto",
    bucket: "backups",
    accessKey: "read-key",
    secretKey: "read-secret",
    usePathStyle: false,
    skipTlsVerify: false,
};

const test = (policy: Record<string, unknown> = {}) =>
    ({
        id: "verification-1",
        artifactId,
        artifact: {
            id: artifactId,
            kind: "VOLUME",
            objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
            fileBytes: BigInt(GIB),
            fileCount: 1,
            run: {
                organizationId: "organization-1",
                policy: {
                    id: "policy-1",
                    appId: "app-1",
                    volumeId: "volume-1",
                    computeId: "compute-1",
                    environmentId: "environment-1",
                    storageConnectionId: "storage-1",
                    encryptedRecoveryKey: "encrypted-key",
                    ...policy,
                },
            },
        },
    }) as unknown as TestRestore;

describe("Test restores of Volume Backups", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        mocks.runCredentials.mockResolvedValue(storage);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("needs room for the Backup's files, on the Volume's Server first", async () => {
        mocks.findVolume.mockResolvedValue({ serverId: "server-1", size: 102_400, imageSize: null });

        const plan = await volumeVerificationService.plan(test());

        expect(plan).toMatchObject({ needs: [], nearServerId: "server-1" });
        expect(plan.neededBytes).toBeGreaterThan(GIB);
        expect(plan.neededBytes).toBeLessThan(2 * GIB);
    });

    it("refuses a Backup whose Volume was deleted", async () => {
        mocks.findVolume.mockResolvedValue(null);

        await expect(volumeVerificationService.plan(test())).rejects.toThrow(
            "This Backup's Volume was deleted, so it can't be tested.",
        );
    });

    it("restores the Backup into the throwaway Volume, as root, with a credential that only reads", async () => {
        const { main, sidecars } = await volumeVerificationService.containers(test(), "throwaway-1");

        expect(sidecars).toEqual([]);
        expect(main.spec.volumes).toEqual([
            { volume: "throwaway-1", path: "/fastploy/volume", readOnly: false, snapshot: null },
        ]);
        expect(main.spec.user).toEqual({ uid: 0, gid: 0 });
        const spec = JSON.parse(Buffer.from(main.bundle.files[0].content, "base64").toString("utf8"));
        expect(spec).toMatchObject({
            action: "RESTORE",
            engine: "VOLUME",
            runId: "verification-1",
            artifactId,
            recoveryKey: "recovery-key",
            volume: { path: "/fastploy/volume" },
            storage,
        });
        expect(spec.database).toBeUndefined();
        expect(mocks.runCredentials).toHaveBeenCalledWith(
            expect.objectContaining({ id: "policy-1" }),
            "RESTORE",
            "verification-1",
            "app-1",
        );
    });

    it("refuses a Backup whose App is gone", async () => {
        await expect(volumeVerificationService.containers(test({ appId: null }), "throwaway-1")).rejects.toThrow(
            "This Backup is no longer available.",
        );
    });
});

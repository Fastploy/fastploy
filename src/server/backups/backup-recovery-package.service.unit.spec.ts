const mocks = vi.hoisted(() => ({ decrypt: vi.fn(), findPolicy: vi.fn() }));

vi.mock("../adapters/db.client", () => ({
    default: { client: { backupPolicy: { findFirst: mocks.findPolicy } } },
}));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: mocks.decrypt } };
});

import { createHmac } from "node:crypto";
import backupRecoveryPackageService from "./backup-recovery-package.service";

describe("BackupRecoveryPackageService", () => {
    beforeEach(() => vi.clearAllMocks());

    it("exports a signed package without object-storage access credentials", async () => {
        mocks.findPolicy.mockResolvedValue({
            id: "policy-1",
            name: "Production",
            kind: "DATABASE_LOGICAL",
            databaseEngine: "POSTGRESQL",
            encryptedRecoveryKey: "encrypted",
            storageConnection: {
                endpoint: "https://storage.example.com",
                region: "auto",
                bucketName: "backups",
                usePathStyle: false,
                encryptedAccessKeyId: "must-not-export",
                encryptedSecretKey: "must-not-export",
            },
        });
        mocks.decrypt.mockReturnValue("recovery-key");

        const exported = await backupRecoveryPackageService.export("organization-1", "policy-1");
        const recoveryPackage = JSON.parse(exported);
        const payload = JSON.parse(Buffer.from(recoveryPackage.payload, "base64url").toString("utf8"));

        expect(payload).toMatchObject({
            recoveryKey: "recovery-key",
            policy: { id: "policy-1" },
            storage: { bucket: "backups" },
        });
        expect(exported).not.toContain("must-not-export");
        expect(recoveryPackage.signature).toBe(
            createHmac("sha256", "recovery-key").update(recoveryPackage.payload).digest("hex"),
        );
    });

    it("refuses to export a schedule that is not a database Backup schedule of the Organization", async () => {
        mocks.findPolicy.mockResolvedValue(null);
        await expect(backupRecoveryPackageService.export("organization-1", "policy-1")).rejects.toThrow(
            "Backup schedule not found.",
        );
    });

    it("has no package for Fastploy Backups, whose bucket no one outside Fastploy can open", async () => {
        mocks.findPolicy.mockResolvedValue({ databaseEngine: "POSTGRESQL", storageConnection: { managed: true } });
        await expect(backupRecoveryPackageService.export("organization-1", "policy-1")).rejects.toThrow(
            "Fastploy Backups restore only through Fastploy.",
        );
    });
});

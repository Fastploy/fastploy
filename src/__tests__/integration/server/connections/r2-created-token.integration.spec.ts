import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import objectStorageConnectionService from "@/server/connections/object-storage-connection.service";

describe("An R2 Storage Connection whose token Fastploy created, with PostgreSQL", () => {
    createPrismaTestContext("r2-created-token");

    const bucket = {
        name: "R2 backups",
        bucketName: "backups",
        endpoint: "https://account-1.r2.cloudflarestorage.com",
        region: "auto",
        usePathStyle: true,
    };

    it("keeps its keys encrypted and hands the token back to delete with the connection", async () => {
        const { organization } = await createTestOrganizationAndCompute("r2-token");
        const saved = await objectStorageConnectionService.save(
            organization.id,
            { ...bucket, accessKeyId: "created-token-id", secretKey: "derived-secret" },
            "account-1",
        );
        const row = await dataAccess.client.objectStorageConnection.findUniqueOrThrow({ where: { id: saved.id } });
        expect(row.cloudflareTokenAccountId).toBe("account-1");
        expect(row.encryptedAccessKeyId).not.toContain("created-token-id");
        expect(row.encryptedSecretKey).not.toContain("derived-secret");

        await expect(
            objectStorageConnectionService.deleteById(organization.id, saved.id, async () => []),
        ).resolves.toEqual({
            bucketName: "backups",
            createdToken: { accountId: "account-1", tokenId: "created-token-id" },
            used: [],
        });
        await expect(
            dataAccess.client.objectStorageConnection.findUniqueOrThrow({ where: { id: saved.id } }),
        ).resolves.toMatchObject({
            encryptedAccessKeyId: "",
            encryptedSecretKey: "",
            cloudflareTokenAccountId: null,
            deletedAt: expect.any(Date),
        });
    });

    it("knows which created tokens of an account a Storage Connection still uses", async () => {
        const { organization } = await createTestOrganizationAndCompute("r2-used");
        await objectStorageConnectionService.save(
            organization.id,
            { ...bucket, accessKeyId: "used-token-id", secretKey: "derived-secret" },
            "account-2",
        );
        await objectStorageConnectionService.save(organization.id, {
            ...bucket,
            name: "Pasted",
            accessKeyId: "pasted-key",
            secretKey: "pasted-secret",
        });
        await expect(objectStorageConnectionService.createdTokenIds("account-2")).resolves.toEqual(
            new Set(["used-token-id"]),
        );
        await expect(objectStorageConnectionService.createdTokenIds("account-3")).resolves.toEqual(new Set());
    });

    it("stops marking the token as created once keys of their own replace the created ones", async () => {
        const { organization } = await createTestOrganizationAndCompute("r2-pasted");
        const saved = await objectStorageConnectionService.save(
            organization.id,
            { ...bucket, accessKeyId: "created-token-id", secretKey: "derived-secret" },
            "account-1",
        );
        // A rename keeps the keys, and with them the token Fastploy deletes.
        await objectStorageConnectionService.save(organization.id, {
            ...bucket,
            id: saved.id,
            name: "Renamed",
            accessKeyId: "",
            secretKey: "",
        });
        await expect(
            dataAccess.client.objectStorageConnection.findUniqueOrThrow({ where: { id: saved.id } }),
        ).resolves.toMatchObject({ name: "Renamed", cloudflareTokenAccountId: "account-1" });

        await objectStorageConnectionService.save(organization.id, {
            ...bucket,
            id: saved.id,
            accessKeyId: "own-key",
            secretKey: "own-secret",
        });
        await expect(
            objectStorageConnectionService.deleteById(organization.id, saved.id, async () => []),
        ).resolves.toEqual({
            bucketName: "backups",
            createdToken: undefined,
            used: [],
        });
    });
});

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

        await expect(objectStorageConnectionService.deleteById(organization.id, saved.id)).resolves.toEqual({
            bucketName: "backups",
            createdToken: { accountId: "account-1", tokenId: "created-token-id" },
        });
        await expect(dataAccess.client.objectStorageConnection.count({ where: { id: saved.id } })).resolves.toBe(0);
    });

    it("leaves a token to the person once keys of their own replace the created ones", async () => {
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
        await expect(objectStorageConnectionService.deleteById(organization.id, saved.id)).resolves.toEqual({
            bucketName: "backups",
            createdToken: undefined,
        });
    });
});

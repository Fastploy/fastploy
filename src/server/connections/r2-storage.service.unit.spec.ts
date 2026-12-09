import { createHash } from "node:crypto";
import { ServiceException } from "@/shared/model/service.exception.model";

const mocks = vi.hoisted(() => ({
    accountToken: vi.fn(),
    createBucket: vi.fn(),
    tokenId: vi.fn(),
    testConnection: vi.fn(),
    save: vi.fn(),
}));
vi.mock("./cloudflare-connection.service", () => ({
    default: { accountToken: mocks.accountToken },
}));
vi.mock("../adapters/cloudflare-api.adapter", async (importOriginal) => ({
    ...(await importOriginal()),
    default: { createBucket: mocks.createBucket, tokenId: mocks.tokenId },
}));
vi.mock("./aws-s3.service", () => ({
    R2_NOT_ENABLED: "R2 is not enabled on this Cloudflare account.",
    default: { testConnection: mocks.testConnection },
}));
vi.mock("./object-storage-connection.service", () => ({ default: { save: mocks.save } }));

import { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import r2StorageService from "./r2-storage.service";

const input = { accountId: "a1", bucketName: "acme-backups", name: "R2 acme-backups", token: "t".repeat(40) };

describe("R2StorageService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // Only a1 is reached, by the connection whose token is access-1.
        mocks.accountToken.mockImplementation(async (_organizationId: string, accountId: string) => {
            if (accountId !== "a1")
                throw new ServiceException("Your Cloudflare connections do not reach that account.");
            return "access-1";
        });
    });

    it("creates a bucket in a connected account, and accepts one the account already has", async () => {
        await r2StorageService.createBucket("org-1", "a1", "acme-backups");
        expect(mocks.createBucket).toHaveBeenCalledWith("access-1", "a1", "acme-backups");
        mocks.createBucket.mockRejectedValueOnce(
            new ServiceException("Cloudflare request failed: The bucket you tried to create already exists"),
        );
        await expect(r2StorageService.createBucket("org-1", "a1", "acme-backups")).resolves.toBeUndefined();
        mocks.createBucket.mockRejectedValueOnce(new ServiceException("Cloudflare request failed: Forbidden"));
        await expect(r2StorageService.createBucket("org-1", "a1", "acme-backups")).rejects.toThrow("Forbidden");
        await expect(r2StorageService.createBucket("org-1", "a2", "acme-backups")).rejects.toThrow(
            "do not reach that account",
        );
    });

    it("says R2 is not enabled on the account, instead of Cloudflare's code for it", async () => {
        mocks.createBucket.mockRejectedValueOnce(
            new CloudflareApiError(403, 10042, "Please enable R2 through the Cloudflare Dashboard."),
        );
        await expect(r2StorageService.createBucket("org-1", "a1", "acme-backups")).rejects.toThrow(
            new ServiceException("R2 is not enabled on this Cloudflare account."),
        );
    });

    it("turns a pasted token into S3 keys and saves the connection once they reach the bucket", async () => {
        mocks.tokenId.mockResolvedValue("token-id");
        mocks.testConnection.mockResolvedValueOnce(undefined);
        await r2StorageService.saveConnection("org-1", input);
        const expected = {
            name: "R2 acme-backups",
            bucketName: "acme-backups",
            endpoint: "https://a1.r2.cloudflarestorage.com",
            region: "auto",
            usePathStyle: true,
            accessKeyId: "token-id",
            secretKey: createHash("sha256").update(input.token).digest("hex"),
        };
        expect(mocks.testConnection).toHaveBeenCalledWith(expect.objectContaining(expected));
        expect(mocks.save).toHaveBeenCalledWith("org-1", expected);

        mocks.save.mockClear();
        mocks.testConnection.mockRejectedValueOnce(
            new ServiceException("The key cannot write files in acme-backups. Give it read, write and delete access."),
        );
        await expect(r2StorageService.saveConnection("org-1", input)).rejects.toThrow(
            "That token cannot reach acme-backups. Give it Object Read & Write on this bucket and paste it again.",
        );
        mocks.testConnection.mockRejectedValueOnce(new ServiceException("There is no bucket named acme-backups."));
        await expect(r2StorageService.saveConnection("org-1", input)).rejects.toThrow("There is no bucket named");
        expect(mocks.save).not.toHaveBeenCalled();
        await expect(r2StorageService.saveConnection("org-1", { ...input, accountId: "a2" })).rejects.toThrow(
            "do not reach that account",
        );
        expect(mocks.tokenId).toHaveBeenCalledTimes(3);
    });
});

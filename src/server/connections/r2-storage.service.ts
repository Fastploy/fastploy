import { createHash } from "node:crypto";
import type { ObjectStorageConnection } from "@prisma/client";
import type { R2StorageConnectionModel } from "@/shared/model/cloudflare.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import cloudflareApiAdapter, { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import s3Service, { R2_NOT_ENABLED } from "./aws-s3.service";
import cloudflareConnectionService from "./cloudflare-connection.service";
import objectStorageConnectionService, { type ObjectStorageCredentials } from "./object-storage-connection.service";

/**
 * The key has to be pasted: Cloudflare's OAuth scopes cannot create API tokens, and R2's S3 access key is the token's
 * ID with the SHA-256 of its value as secret.
 */
class R2StorageService {
    async createBucket(organizationId: string, accountId: string, bucketName: string): Promise<void> {
        const token = await cloudflareConnectionService.accountToken(organizationId, accountId);
        try {
            await cloudflareApiAdapter.createBucket(token, accountId, bucketName);
        } catch (error) {
            if (error instanceof CloudflareApiError && error.r2NotEnabled) throw new ServiceException(R2_NOT_ENABLED);
            // R2 bucket names are unique within an account, so an existing one is this account's own.
            if (!(error instanceof ServiceException && /already exists/i.test(error.message))) throw error;
        }
    }

    async saveConnection(organizationId: string, input: R2StorageConnectionModel): Promise<ObjectStorageConnection> {
        // Only accounts the Organization's connections reach can hold its buckets.
        await cloudflareConnectionService.accountToken(organizationId, input.accountId);
        const accessKeyId = await cloudflareApiAdapter.tokenId(input.token, input.accountId);
        const connection = {
            name: input.name,
            bucketName: input.bucketName,
            endpoint: `https://${input.accountId}.r2.cloudflarestorage.com`,
            region: "auto",
            usePathStyle: true,
            accessKeyId,
            secretKey: createHash("sha256").update(input.token).digest("hex"),
        };
        const credentials = { ...connection, organizationId, storageClass: null } as ObjectStorageCredentials;
        await s3Service.testConnection(credentials).catch((error: unknown) => {
            // R2 names its permission Object Read & Write; the rest of the message is the same as elsewhere.
            if (error instanceof ServiceException && error.message.startsWith("The key cannot"))
                throw new ServiceException(
                    `That token cannot reach ${input.bucketName}. Give it Object Read & Write on this bucket and paste it again.`,
                );
            throw error;
        });
        return objectStorageConnectionService.save(organizationId, connection);
    }
}

const r2StorageService = new R2StorageService();
export default r2StorageService;

import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ObjectStorageConnection } from "@prisma/client";
import { type R2StorageConnectionModel, r2TokenName } from "@/shared/model/cloudflare.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import cloudflareApiAdapter, { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import backupPolicyRemovalService from "../backups/backup-policy-removal.service";
import s3Service, { R2_NOT_ENABLED } from "./aws-s3.service";
import cloudflareConnectionService from "./cloudflare-connection.service";
import objectStorageConnectionService, {
    type CreatedR2Token,
    type ObjectStorageCredentials,
} from "./object-storage-connection.service";

/** Cloudflare's permission group for reading, writing and listing the objects of the buckets a token names. */
const R2_OBJECT_WRITE = "Workers R2 Storage Bucket Item Write";
/** A token Cloudflare just created can take a few seconds to reach R2. */
const NEW_TOKEN_ATTEMPTS = 5;
const NEW_TOKEN_WAIT_MS = 2_000;

/** R2's S3 secret access key is the SHA-256 of the API token's value, in hex (Cloudflare's R2 token docs). */
export function r2SecretKey(tokenValue: string) {
    return createHash("sha256").update(tokenValue).digest("hex");
}

/** What the S3 test reads of a connection not saved yet. */
function credentialsOf(organizationId: string, connection: object) {
    return { ...connection, organizationId, storageClass: null } as ObjectStorageCredentials;
}

const leftBackupsWarning = (bucketName: string, folders: string[]) =>
    `Old Backups are still in the bucket ${bucketName}, and Fastploy could not delete them. Delete ${folders.length === 1 ? "this folder" : "these folders"} there yourself: ${folders.join(", ")}`;

/**
 * R2's S3 keys are an API token: the access key is the token's ID and the secret the SHA-256 of its value. With the
 * optional Account API Tokens Write scope Fastploy creates a token for the bucket alone; otherwise the person pastes
 * one they made.
 */
class R2StorageService {
    /** Answers whether the connection may create the bucket's keys, or the person pastes them. */
    async createBucket(
        organizationId: string,
        accountId: string,
        bucketName: string,
    ): Promise<{ keys: "create" | "paste" }> {
        const connection = await cloudflareConnectionService.accountConnection(
            organizationId,
            accountId,
            "account-api-tokens.write",
        );
        const token = await cloudflareConnectionService.accessToken(connection.id);
        try {
            await cloudflareApiAdapter.createBucket(token, accountId, bucketName);
        } catch (error) {
            if (error instanceof CloudflareApiError && error.r2NotEnabled) throw new ServiceException(R2_NOT_ENABLED);
            // R2 bucket names are unique within an account, so an existing one is this account's own.
            if (!(error instanceof ServiceException && /already exists/i.test(error.message))) throw error;
        }
        return { keys: connection.scopes.includes("account-api-tokens.write") ? "create" : "paste" };
    }

    async saveConnection(organizationId: string, input: R2StorageConnectionModel): Promise<ObjectStorageConnection> {
        // Only accounts the Organization's connections reach can hold its buckets.
        const connection = await cloudflareConnectionService.accountConnection(
            organizationId,
            input.accountId,
            "account-api-tokens.write",
        );
        if (input.token) return this.savePasted(organizationId, input, input.token);
        const token = await cloudflareConnectionService.scopedToken(connection.id, "account-api-tokens.write");
        const created = await this.createToken(token, input);
        const saved = { ...this.destination(input), accessKeyId: created.id, secretKey: r2SecretKey(created.value) };
        try {
            await this.untilReachable(credentialsOf(organizationId, saved));
            return await objectStorageConnectionService.save(organizationId, saved, input.accountId);
        } catch (error) {
            // Nothing keeps the token's keys, so it goes again.
            await cloudflareApiAdapter
                .deleteAccountToken(token, input.accountId, created.id)
                .catch((cleanup: unknown) =>
                    console.warn(
                        "[R2] Token not deleted after a failed save.",
                        cleanup instanceof Error ? cleanup.message : cleanup,
                    ),
                );
            throw error;
        }
    }

    /**
     * Deletes the Storage Connection, then the R2 API token Fastploy created for it. What Fastploy could not delete is
     * named in `warning`, to delete by hand: the connection is gone either way.
     */
    async deleteConnection(organizationId: string, id: string): Promise<{ warning: string | null }> {
        const { bucketName, createdToken, used } = await objectStorageConnectionService.deleteById(
            organizationId,
            id,
            () => backupPolicyRemovalService.clearBeforeDeletion({ storageConnectionId: id }),
        );
        const left = used.length > 0 && leftBackupsWarning(bucketName, used);
        const token = createdToken && (await this.deleteCreatedToken(organizationId, bucketName, createdToken));
        return { warning: [left, token].filter(Boolean).join(" ") || null };
    }

    /**
     * Deletes an R2 API token Fastploy created once nothing uses its keys any more, such as after keys pasted in its
     * place. Answers the sentence to show when Cloudflare would not, so the person deletes it by hand.
     */
    async deleteCreatedToken(organizationId: string, bucketName: string, created: CreatedR2Token) {
        try {
            const token = await cloudflareConnectionService.accountToken(
                organizationId,
                created.accountId,
                "account-api-tokens.write",
            );
            await cloudflareApiAdapter.deleteAccountToken(token, created.accountId, created.tokenId);
            return null;
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return `Delete the API token “${r2TokenName(bucketName)}” in Cloudflare yourself: Fastploy could not. ${reason}`;
        }
    }

    private async createToken(token: string, input: R2StorageConnectionModel) {
        // One a timed-out or interrupted attempt left behind goes first, so the account keeps one per bucket.
        await this.deleteUnused(token, input);
        try {
            const permissionGroupId = await cloudflareApiAdapter.permissionGroupId(
                token,
                input.accountId,
                R2_OBJECT_WRITE,
            );
            return await cloudflareApiAdapter.createAccountToken(token, input.accountId, {
                name: r2TokenName(input.bucketName),
                permissionGroupId,
                // Buckets without a jurisdiction are in `default`.
                resources: { [`com.cloudflare.edge.r2.bucket.${input.accountId}_default_${input.bucketName}`]: "*" },
            });
        } catch (error) {
            // Cloudflare may have created it before the answer was lost.
            await this.deleteUnused(token, input);
            const reason = error instanceof Error ? error.message : String(error);
            // The grant allows it, but the person's role in the account may not.
            const role =
                error instanceof CloudflareApiError && error.status === 403
                    ? " Creating API tokens takes the Super Administrator or API Token Provisioning role in the Cloudflare account."
                    : "";
            throw new ServiceException(
                `Fastploy could not create the bucket's key. Paste one instead. ${reason}${role}`,
            );
        }
    }

    /** Deletes the bucket's tokens by Fastploy's exact name that no Storage Connection uses. Best-effort. */
    private async deleteUnused(token: string, input: R2StorageConnectionModel) {
        try {
            const name = r2TokenName(input.bucketName);
            const [tokens, used] = await Promise.all([
                cloudflareApiAdapter.accountTokens(token, input.accountId),
                objectStorageConnectionService.createdTokenIds(input.accountId),
            ]);
            for (const unused of tokens.filter((listed) => listed.name === name && !used.has(listed.id)))
                await cloudflareApiAdapter.deleteAccountToken(token, input.accountId, unused.id);
        } catch (error) {
            console.warn("[R2] Unused tokens not deleted.", error instanceof Error ? error.message : error);
        }
    }

    private async untilReachable(credentials: ObjectStorageCredentials) {
        for (let attempt = 1; ; attempt++) {
            try {
                return await s3Service.testConnection(credentials);
            } catch (error) {
                if (attempt >= NEW_TOKEN_ATTEMPTS) throw error;
                await delay(NEW_TOKEN_WAIT_MS);
            }
        }
    }

    private async savePasted(organizationId: string, input: R2StorageConnectionModel, token: string) {
        const accessKeyId = await cloudflareApiAdapter.tokenId(token, input.accountId);
        const connection = { ...this.destination(input), accessKeyId, secretKey: r2SecretKey(token) };
        await s3Service.testConnection(credentialsOf(organizationId, connection)).catch((error: unknown) => {
            // R2 names its permission Object Read & Write; the rest of the message is the same as elsewhere.
            if (error instanceof ServiceException && error.message.startsWith("The key cannot"))
                throw new ServiceException(
                    `That token cannot reach ${input.bucketName}. Give it Object Read & Write on this bucket and paste it again.`,
                );
            throw error;
        });
        return objectStorageConnectionService.save(organizationId, connection);
    }

    private destination(input: R2StorageConnectionModel) {
        return {
            name: input.name,
            bucketName: input.bucketName,
            endpoint: `https://${input.accountId}.r2.cloudflarestorage.com`,
            region: "auto",
            usePathStyle: true,
        };
    }
}

const r2StorageService = new R2StorageService();
export default r2StorageService;

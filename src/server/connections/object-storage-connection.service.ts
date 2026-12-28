import { type ObjectStorageConnection, Prisma } from "@prisma/client";
import type { ObjectStorageConnectionEditModel } from "@/shared/model/object-storage-connection-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { ParamService } from "../platform/param.service";
import { CryptoUtils } from "../utils/crypto.utils";
import { liveChanges } from "../utils/live-changes.utils";
import fastployBackupsService, { type BackupStorageAccess, FASTPLOY_BACKUPS_NAME } from "./fastploy-backups.service";

export type ObjectStorageCredentials = ObjectStorageConnection & {
    accessKeyId: string;
    secretKey: string;
    /** Set for Fastploy Backups, whose credentials are short-lived. */
    sessionToken?: string;
};

/** An R2 API token Fastploy created for a bucket, whose ID is the bucket's access key. */
export type CreatedR2Token = { accountId: string; tokenId: string };

class ObjectStorageConnectionService {
    /** Refuses while a Backup schedule or a Compute's images use it. */
    private async deletable(organizationId: string, id: string) {
        const connection = await dataAccess.client.objectStorageConnection.findFirst({
            where: { id, organizationId, deletedAt: null },
            select: {
                managed: true,
                bucketName: true,
                cloudflareTokenAccountId: true,
                encryptedAccessKeyId: true,
                _count: { select: { backupPolicies: { where: { deletedAt: null } } } },
            },
        });
        if (!connection) throw new ServiceException("Storage Connection not found.");
        if (connection.managed) throw new ServiceException(`${FASTPLOY_BACKUPS_NAME} cannot be deleted.`);
        if (connection._count.backupPolicies > 0)
            throw new ServiceException("Remove Backup schedules using this Storage Connection before deleting it.");
        const images = await dataAccess.client.computeSetting.findFirst({
            where: { name: ParamService.REGISTRY_SOTRAGE_LOCATION, value: id, compute: { organizationId } },
            select: { compute: { select: { name: true } } },
        });
        if (images)
            throw new ServiceException(
                `Compute ${images.compute.name} keeps its images in this Storage Connection. Choose another storage under Keep images in, in its settings, then deploy its Apps again before deleting this one.`,
            );
        return connection;
    }

    /**
     * Its row stays without its keys, since deleted schedules, and the records of restores from their Backups, name it.
     * `lastUse` runs before the keys go. Answers the R2 API token Fastploy created for the bucket, which is left to
     * delete in Cloudflare.
     */
    async deleteById<T>(
        organizationId: string,
        id: string,
        lastUse: () => Promise<T>,
    ): Promise<{ bucketName: string; createdToken: CreatedR2Token | undefined; used: T }> {
        try {
            const connection = await this.deletable(organizationId, id);
            const used = await lastUse();
            const deleted = await dataAccess.client.objectStorageConnection.updateMany({
                where: { id, organizationId, deletedAt: null, backupPolicies: { none: { deletedAt: null } } },
                data: {
                    deletedAt: new Date(),
                    name: id,
                    encryptedAccessKeyId: "",
                    encryptedSecretKey: "",
                    cloudflareTokenAccountId: null,
                },
            });
            if (deleted.count === 0) throw new ServiceException("This Storage Connection changed. Try again.");
            const accountId = connection.cloudflareTokenAccountId;
            return {
                bucketName: connection.bucketName,
                createdToken: accountId
                    ? { accountId, tokenId: CryptoUtils.decrypt(connection.encryptedAccessKeyId) }
                    : undefined,
                used,
            };
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "connections" });
        }
    }

    /** The IDs of the R2 API tokens Fastploy created in the account that a Storage Connection still uses. */
    async createdTokenIds(accountId: string): Promise<Set<string>> {
        const connections = await dataAccess.client.objectStorageConnection.findMany({
            where: { cloudflareTokenAccountId: accountId },
            select: { encryptedAccessKeyId: true },
        });
        return new Set(connections.map(({ encryptedAccessKeyId }) => CryptoUtils.decrypt(encryptedAccessKeyId)));
    }

    async getAll(organizationId: string): Promise<ObjectStorageConnection[]> {
        await fastployBackupsService.ensure(organizationId);
        const connections = await dataAccess.client.objectStorageConnection.findMany({
            where: { organizationId, deletedAt: null },
            orderBy: [{ managed: "desc" }, { name: "asc" }],
        });
        // Switched off on this installation, Fastploy Backups is no longer offered; its schedules keep their row.
        const offered = fastployBackupsService.available();
        return connections
            .filter((connection) => offered || !connection.managed)
            .map((connection) => ({ ...connection, encryptedAccessKeyId: "", encryptedSecretKey: "" }));
    }

    /** An Organization's own bucket only, since the registry keeps its key. */
    async getCredentialsByIdSystem(id: string): Promise<ObjectStorageCredentials> {
        const target = await dataAccess.client.objectStorageConnection.findUniqueOrThrow({
            where: { id, deletedAt: null },
        });
        if (target.managed) throw new ServiceException(`${FASTPLOY_BACKUPS_NAME} only holds database backups.`);
        return this.withCredentials(target);
    }

    /**
     * An own bucket's key serves every job; Fastploy Backups signs a credential for the job's policy and use, which the
     * caller must name.
     */
    async getCredentials(
        organizationId: string,
        id: string,
        access?: Omit<BackupStorageAccess, "organizationId">,
    ): Promise<ObjectStorageCredentials> {
        const target = await dataAccess.client.objectStorageConnection.findFirstOrThrow({
            where: { id, organizationId, deletedAt: null },
        });
        if (!target.managed) return this.withCredentials(target);
        if (!access) throw new ServiceException(`${FASTPLOY_BACKUPS_NAME} only holds database backups.`);
        const { accessKeyId, secretAccessKey, sessionToken } = fastployBackupsService.credentials({
            organizationId,
            ...access,
        });
        return { ...target, accessKeyId, secretKey: secretAccessKey, sessionToken };
    }

    /** `cloudflareTokenAccountId` marks keys of an R2 API token Fastploy created in that account. */
    async save(
        organizationId: string,
        item: ObjectStorageConnectionEditModel,
        cloudflareTokenAccountId: string | null = null,
    ): Promise<ObjectStorageConnection> {
        try {
            const existing = item.id
                ? await dataAccess.client.objectStorageConnection.findFirstOrThrow({
                      where: { id: item.id, organizationId, deletedAt: null },
                  })
                : undefined;
            if (existing?.managed || item.name.trim() === FASTPLOY_BACKUPS_NAME)
                throw new ServiceException(`${FASTPLOY_BACKUPS_NAME} is Fastploy's own storage and cannot be edited.`);
            if (!existing && (!item.accessKeyId || !item.secretKey)) {
                throw new ServiceException("Access key and secret key are required.");
            }
            if (
                existing &&
                (existing.endpoint !== item.endpoint ||
                    existing.bucketName !== item.bucketName ||
                    existing.region !== item.region ||
                    existing.usePathStyle !== item.usePathStyle)
            ) {
                throw new ServiceException(
                    "Storage Connection destination cannot change. Create a new Storage Connection for the new destination.",
                );
            }
            const data = {
                organizationId,
                name: item.name,
                bucketName: item.bucketName,
                endpoint: item.endpoint,
                region: item.region,
                usePathStyle: item.usePathStyle,
                storageClass: item.storageClass,
                roleArn: item.roleArn || null,
                // Keys pasted over created ones leave the token to the person.
                ...(item.accessKeyId || !existing ? { cloudflareTokenAccountId } : {}),
                encryptedAccessKeyId: item.accessKeyId
                    ? CryptoUtils.encrypt(item.accessKeyId)
                    : existing?.encryptedAccessKeyId,
                encryptedSecretKey: item.secretKey ? CryptoUtils.encrypt(item.secretKey) : existing?.encryptedSecretKey,
            };
            return await this.write(item.id, data).catch((error: unknown) => {
                if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
                    throw new ServiceException(
                        `A Storage Connection named ${item.name} already exists. Choose another name.`,
                    );
                throw error;
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "connections" });
        }
    }

    /** A new one always carries both keys. */
    private write(
        id: string | undefined,
        data: Omit<
            Prisma.ObjectStorageConnectionUncheckedCreateInput,
            "encryptedAccessKeyId" | "encryptedSecretKey"
        > & {
            encryptedAccessKeyId?: string;
            encryptedSecretKey?: string;
        },
    ) {
        if (id)
            return dataAccess.client.objectStorageConnection.update({
                where: { id, organizationId: data.organizationId },
                data,
            });
        return dataAccess.client.objectStorageConnection.create({
            data: {
                ...data,
                encryptedAccessKeyId: data.encryptedAccessKeyId as string,
                encryptedSecretKey: data.encryptedSecretKey as string,
            },
        });
    }

    private async withCredentials(storageConnection: ObjectStorageConnection): Promise<ObjectStorageCredentials> {
        return {
            ...storageConnection,
            accessKeyId: CryptoUtils.decrypt(storageConnection.encryptedAccessKeyId),
            secretKey: CryptoUtils.decrypt(storageConnection.encryptedSecretKey),
        };
    }
}

const objectStorageConnectionService = new ObjectStorageConnectionService();
export default objectStorageConnectionService;

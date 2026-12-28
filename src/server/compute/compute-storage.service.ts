import {
    AbortMultipartUploadCommand,
    ListMultipartUploadsCommand,
    type ListMultipartUploadsCommandOutput,
    ListObjectsV2Command,
    S3Client,
} from "@aws-sdk/client-s3";
import { AssumeRoleCommand, GetFederationTokenCommand, STSClient } from "@aws-sdk/client-sts";
import type { ObjectStorageConnection } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import {
    endpointUrl,
    isAmazonS3,
    r2AccountOf,
    type StorageScoping,
    scopingOf,
} from "@/shared/utils/storage-scoping.utils";
import dataAccess from "../adapters/db.client";
import { RUNNER_STORAGE_TTL_SECONDS } from "../backups/backup-task.utils";
import { customerStorageRequestHandler } from "../connections/aws-s3.service";
import { platformBucket } from "../connections/fastploy-backups.service";
import { mintR2Credentials, type R2ParentKey } from "../connections/r2-temporary-credentials.utils";
import { ParamService } from "../platform/param.service";
import { CryptoUtils } from "../utils/crypto.utils";
import computeSettingService from "./compute-setting.service";
import {
    ASSUME_ROLE_TTL_SECONDS,
    FEDERATION_TTL_SECONDS,
    type MintedCredential,
    R2_TTL_SECONDS,
    r2ActionsOf,
    type StorageConsumer,
    type StorageLocation,
    sessionPolicy,
} from "./compute-storage.utils";

/** The key never leaves the server. */
export type ComputeStorage = StorageLocation & {
    connectionId: string | null;
    scoping: StorageScoping;
    key: { accessKeyId: string; secretAccessKey: string };
    roleArn: string | null;
};

type Connection = Pick<
    ObjectStorageConnection,
    | "id"
    | "bucketName"
    | "endpoint"
    | "region"
    | "usePathStyle"
    | "roleArn"
    | "managed"
    | "encryptedAccessKeyId"
    | "encryptedSecretKey"
>;

/** It reaches nothing a Compute keeps. */
const CHECK_PREFIX = "fastploy-connection-check/";

function ownStorage(connection: Connection): ComputeStorage {
    return {
        connectionId: connection.id,
        bucket: connection.bucketName,
        endpoint: endpointUrl(connection.endpoint).origin,
        region: connection.region,
        pathStyle: connection.usePathStyle,
        scoping: scopingOf(connection),
        key: {
            accessKeyId: CryptoUtils.decrypt(connection.encryptedAccessKeyId),
            secretAccessKey: CryptoUtils.decrypt(connection.encryptedSecretKey),
        },
        roleArn: connection.roleArn,
    };
}

function fastployStorage(): ComputeStorage | undefined {
    const platform = platformBucket();
    if (!platform) return undefined;
    return {
        connectionId: null,
        bucket: platform.bucket,
        endpoint: platform.endpoint,
        region: "auto",
        pathStyle: true,
        scoping: "R2",
        key: { accessKeyId: platform.accessKeyId, secretAccessKey: platform.secretAccessKey },
        roleArn: null,
    };
}

function s3Client(storage: ComputeStorage) {
    return new S3Client({
        region: storage.region,
        endpoint: storage.endpoint,
        forcePathStyle: storage.pathStyle,
        credentials: storage.key,
        ...(storage.connectionId === null ? {} : { requestHandler: customerStorageRequestHandler }),
        maxAttempts: 3,
    });
}

function r2Parent(storage: ComputeStorage): R2ParentKey {
    if (storage.connectionId === null) {
        const platform = platformBucket();
        if (!platform) throw new ServiceException("Fastploy's storage is not available on this installation.");
        return platform;
    }
    const accountId = r2AccountOf(storage.endpoint);
    if (!accountId) throw new Error("Only an R2 endpoint names its account.");
    return { accountId, endpoint: storage.endpoint, ...storage.key };
}

function stsClient(storage: ComputeStorage) {
    return new STSClient({
        // STS signs for a region; R2 and MinIO's `auto` is none of Amazon's.
        region: storage.region === "auto" ? "us-east-1" : storage.region,
        credentials: storage.key,
        // Amazon's regional STS endpoint; any other storage answers STS at its own endpoint, as MinIO does.
        ...(isAmazonS3(storage.endpoint) ? {} : { endpoint: storage.endpoint }),
        requestHandler: customerStorageRequestHandler,
        maxAttempts: 2,
    });
}

/** STS accepts `[\w+=,.@-]` in a session name. */
const sessionName = (consumer: StorageConsumer, subject: string, length: number) =>
    `fastploy-${consumer.toLowerCase()}-${subject}`.replace(/[^\w+=,.@-]/g, "-").slice(0, length);

function scopingProblem(storage: ComputeStorage, error: Error & { Code?: string }): string {
    const code = error.Code ?? error.name;
    if (code === "ValidationError" && /duration/i.test(error.message))
        return `${storage.roleArn} lets a session last less than 12 hours. Set its maximum session duration to 12 hours.`;
    if (storage.roleArn) return `The key cannot assume ${storage.roleArn}: ${error.message}`;
    return `The key cannot create federation tokens: give it sts:GetFederationToken. ${error.message}`;
}

/** A Backup run's or a restore's, which ends with its run; `AssumeRole`'s 12 hours are shorter already. */
const runs = (consumer: StorageConsumer) => consumer === "BACKUP" || consumer === "RESTORE";

/** Every credential this mints reaches one prefix, as far as the storage allows (`StorageScoping`). */
class ComputeStorageService {
    async forRegistry(computeId: string, organizationId: string): Promise<ComputeStorage | undefined> {
        const location = await computeSettingService.getString(computeId, ParamService.REGISTRY_SOTRAGE_LOCATION);
        const connection = location
            ? await dataAccess.client.objectStorageConnection.findFirst({
                  where: { id: location, organizationId, managed: false, deletedAt: null },
              })
            : null;
        return connection ? ownStorage(connection) : fastployStorage();
    }

    forConnection(connection: Connection): ComputeStorage | undefined {
        return connection.managed ? fastployStorage() : ownStorage(connection);
    }

    clientOf(storage: ComputeStorage) {
        return s3Client(storage);
    }

    async mint(
        storage: ComputeStorage,
        consumer: StorageConsumer,
        subject: string,
        prefix: string,
        now = Date.now(),
    ): Promise<MintedCredential> {
        if (storage.scoping === "KEY") return { ...storage.key };
        if (storage.scoping === "R2") {
            const { sessionToken, expiresAt, ...key } = mintR2Credentials(
                r2Parent(storage),
                {
                    bucket: storage.bucket,
                    actions: r2ActionsOf(consumer),
                    prefixes: [prefix],
                    ttlSeconds: runs(consumer) ? RUNNER_STORAGE_TTL_SECONDS : R2_TTL_SECONDS,
                },
                now,
            );
            return { ...key, sessionToken, expiresAt };
        }
        return this.mintWithSessionPolicy(storage, consumer, subject, prefix);
    }

    /** Amazon S3 keys need `sts:GetFederationToken`, and a named role must let its sessions last 12 hours. */
    async checkScoping(
        connection: Pick<Connection, "bucketName" | "endpoint" | "region" | "usePathStyle" | "roleArn">,
        key: { accessKeyId: string; secretAccessKey: string },
    ): Promise<void> {
        if (scopingOf(connection) !== "STS") return;
        const storage: ComputeStorage = {
            connectionId: "check",
            bucket: connection.bucketName,
            endpoint: endpointUrl(connection.endpoint).origin,
            region: connection.region,
            pathStyle: connection.usePathStyle,
            scoping: "STS",
            key,
            roleArn: connection.roleArn,
        };
        await this.mintWithSessionPolicy(storage, "REGISTRY", "check", CHECK_PREFIX).catch((error: Error) => {
            throw new ServiceException(scopingProblem(storage, error));
        });
    }

    async measure(storage: ComputeStorage, prefix: string): Promise<{ bytes: number; objects: number }> {
        const client = s3Client(storage);
        let token: string | undefined;
        let bytes = 0;
        let objects = 0;
        do {
            const page = await client.send(
                new ListObjectsV2Command({ Bucket: storage.bucket, Prefix: prefix, ContinuationToken: token }),
            );
            for (const { Size } of page.Contents ?? []) {
                bytes += Size ?? 0;
                objects += 1;
            }
            token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
        return { bytes, objects };
    }

    /** Ends the uploads begun before `before` that never finished, whose parts the bucket would keep for good. */
    async abortUploads(storage: ComputeStorage, prefix: string, before: Date): Promise<number> {
        const client = s3Client(storage);
        const bucket = { Bucket: storage.bucket };
        let marker: { KeyMarker?: string; UploadIdMarker?: string } | undefined = {};
        let aborted = 0;
        while (marker) {
            const page: ListMultipartUploadsCommandOutput = await client.send(
                new ListMultipartUploadsCommand({ ...bucket, Prefix: prefix, ...marker }),
            );
            for (const { Key, UploadId, Initiated } of page.Uploads ?? []) {
                if (!Key || !UploadId || !Initiated || Initiated >= before) continue;
                await client.send(new AbortMultipartUploadCommand({ ...bucket, Key, UploadId }));
                aborted += 1;
            }
            marker = page.IsTruncated
                ? { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker }
                : undefined;
        }
        return aborted;
    }

    private async mintWithSessionPolicy(
        storage: ComputeStorage,
        consumer: StorageConsumer,
        subject: string,
        prefix: string,
    ): Promise<MintedCredential> {
        const Policy = sessionPolicy(storage.bucket, prefix, consumer);
        const client = stsClient(storage);
        const { Credentials } = storage.roleArn
            ? await client.send(
                  new AssumeRoleCommand({
                      RoleArn: storage.roleArn,
                      RoleSessionName: sessionName(consumer, subject, 64),
                      Policy,
                      DurationSeconds: ASSUME_ROLE_TTL_SECONDS,
                  }),
              )
            : await client.send(
                  new GetFederationTokenCommand({
                      Name: sessionName(consumer, subject, 32),
                      Policy,
                      DurationSeconds: runs(consumer) ? RUNNER_STORAGE_TTL_SECONDS : FEDERATION_TTL_SECONDS,
                  }),
              );
        if (!Credentials?.AccessKeyId || !Credentials.SecretAccessKey || !Credentials.Expiration)
            throw new ServiceException("The storage returned no credential.");
        return {
            accessKeyId: Credentials.AccessKeyId,
            secretAccessKey: Credentials.SecretAccessKey,
            sessionToken: Credentials.SessionToken,
            expiresAt: Credentials.Expiration,
        };
    }
}

const computeStorageService = new ComputeStorageService();
export default computeStorageService;

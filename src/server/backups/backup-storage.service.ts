import { createHmac, timingSafeEqual } from "node:crypto";
import {
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    type S3Client,
} from "@aws-sdk/client-s3";
import type { ObjectStorageConnection } from "@prisma/client";
import * as z from "zod";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import computeStorageService, { type ComputeStorage } from "../compute/compute-storage.service";
import type { StorageConsumer } from "../compute/compute-storage.utils";
import { JOB_STORAGE_TTL_SECONDS } from "../connections/fastploy-backups.service";
import objectStorageConnectionService from "../connections/object-storage-connection.service";
import backupPolicyUtils from "./backup-policy.utils";
import { backupRunnerStorage } from "./backup-runner-storage.utils";

const partsManifest = z.object({
    version: z.literal(1),
    totalSize: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    parts: z.array(z.object({ key: z.string().min(1), size: z.number().int().nonnegative() })),
});

const walRecord = z.object({
    version: z.literal(2),
    organizationId: z.string(),
    policyId: z.string(),
    generation: z.number().int().positive(),
    objectKey: z.string().min(1),
    fileName: z.string(),
    timelineId: z.number().int().nonnegative(),
    endLsn: z.string().optional(),
    receivedAt: z.string().optional(),
    hmacSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** The last segment, its partial upload, and one more. */
const ARCHIVE_END_RECORDS = 3;

type StoredBackup = { objectKey: string; metadataObjectKey: string; sha256: string; storedBytes: number };

type Policy = { id: string; organizationId: string; storageConnectionId: string };

const DELETE_BATCH = 1000;
const HEAD_CONCURRENCY = 8;

const runPrefix = (policy: Policy, runId: string) =>
    `organizations/${policy.organizationId}/backup-policies/${policy.id}/runs/${runId}/`;

const policyPrefix = (policy: Policy) => `organizations/${policy.organizationId}/backup-policies/${policy.id}/`;

export function lsnValue(lsn: string): bigint | undefined {
    const [high, low, ...rest] = lsn.split("/");
    if (!high || !low || rest.length > 0 || !/^[0-9A-Fa-f]{1,8}$/.test(high) || !/^[0-9A-Fa-f]{1,8}$/.test(low))
        return undefined;
    return (BigInt(`0x${high}`) << BigInt(32)) | BigInt(`0x${low}`);
}

/** The runner signs the record as Go's `json.Marshal` writes it with an empty signature. */
export function walRecordSigned(body: string, signature: string, recoveryKey: string): boolean {
    const unsigned = body.trim().replace(`"hmacSha256":"${signature}"`, `"hmacSha256":""`);
    if (unsigned === body.trim()) return false;
    const expected = createHmac("sha256", recoveryKey).update(unsigned).digest();
    return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

/** Its segments are replayed only from a Backup of that generation and timeline. */
const walLine = (generation: number, timelineId: number) => `${generation}/${timelineId}`;

export function walReceivedAt(
    policy: Policy,
    generation: number,
    key: string,
    body: string,
    recoveryKey: string,
): Date | undefined {
    const record = walRecord.safeParse(JSON.parse(body)).data;
    if (!record?.receivedAt || !walRecordSigned(body, record.hmacSha256, recoveryKey)) return undefined;
    const own = record.organizationId === policy.organizationId && record.policyId === policy.id;
    if (!own || record.generation !== generation || `${record.objectKey}.wal.json` !== key) return undefined;
    const at = new Date(record.receivedAt);
    return Number.isNaN(at.getTime()) ? undefined : at;
}

function walSegmentExpired(
    policy: Policy,
    key: string,
    body: string,
    recoveryKey: string,
    thresholds: Map<string, bigint | undefined>,
): boolean {
    const record = walRecord.safeParse(JSON.parse(body)).data;
    if (!record || !walRecordSigned(body, record.hmacSha256, recoveryKey)) return false;
    const own = record.organizationId === policy.organizationId && record.policyId === policy.id;
    if (!own || `${record.objectKey}.wal.json` !== key || record.fileName.endsWith(".history")) return false;
    const threshold = thresholds.get(walLine(record.generation, record.timelineId));
    const end = record.endLsn ? lsnValue(record.endLsn) : undefined;
    return threshold !== undefined && end !== undefined && end <= threshold;
}

/**
 * A runner's credential reaches its run's objects only and deletes nothing; only the control plane deletes, so no
 * Server ever holds a credential that deletes a Backup.
 */
class BackupStorageService {
    /**
     * A bucket that can mint no scoped credential (`KEY`) gives its key, which reaches the whole bucket, only to a
     * Production App's task.
     */
    async runCredentials(
        policy: Policy,
        consumer: Extract<StorageConsumer, "BACKUP" | "RESTORE">,
        runId: string,
        appId: string,
    ) {
        const connection = await this.connection(policy);
        if (connection.managed) {
            const storage = await objectStorageConnectionService.getCredentials(policy.organizationId, connection.id, {
                policyId: policy.id,
                ...(consumer === "BACKUP" ? { runId, use: "write" } : { use: "read" }),
                ttlSeconds: JOB_STORAGE_TTL_SECONDS,
            });
            return backupRunnerStorage(storage);
        }
        const storage = this.storageOf(connection);
        if (storage.scoping === "KEY")
            backupPolicyUtils.assertMayHoldStorageKey(connection, await this.taskApp(policy, appId));
        const prefix = consumer === "BACKUP" ? runPrefix(policy, runId) : policyPrefix(policy);
        const minted = await computeStorageService.mint(storage, consumer, runId, prefix);
        return backupRunnerStorage({
            ...connection,
            accessKeyId: minted.accessKeyId,
            secretKey: minted.secretAccessKey,
            sessionToken: minted.sessionToken,
        });
    }

    /** A runner that stopped halfway left no parts list, so a partial dump is never taken for a Backup. */
    async unconfirmed(policy: Policy, stored: StoredBackup): Promise<string | undefined> {
        const { client, bucket } = this.client(await this.connection(policy));
        const body = await this.read(client, bucket, `${stored.objectKey}.parts`);
        if (body === undefined) return "The Backup's parts list is missing from its storage.";
        const manifest = partsManifest.safeParse(JSON.parse(body));
        if (!manifest.success) return "The Backup's parts list in its storage cannot be read.";
        const { totalSize, sha256, parts } = manifest.data;
        if (totalSize !== stored.storedBytes || sha256 !== stored.sha256)
            return "The Backup in its storage differs from what the runner reported.";
        if (parts.reduce((sum, { size }) => sum + size, 0) !== totalSize)
            return "The Backup's parts in its storage do not add up to its size.";
        const keys = [...parts.map(({ key }) => key), stored.metadataObjectKey];
        const missing = await mapConcurrent(keys, HEAD_CONCURRENCY, (key) => this.exists(client, bucket, key));
        if (missing.includes(false)) return "Part of the Backup is missing from its storage.";
        return undefined;
    }

    async removeRun(policy: Policy, runId: string): Promise<void> {
        const { client, bucket } = this.client(await this.connection(policy));
        await this.deleteAll(client, bucket, await this.list(client, bucket, runPrefix(policy, runId)));
    }

    /** A record whose signature does not hold is left, so nothing written by another hand is deleted. */
    async removeWal(
        policy: Policy,
        recoveryKey: string,
        keepFrom: Array<{ generation: number; timelineId: string; lsn: string }>,
    ): Promise<number> {
        const thresholds = new Map(
            keepFrom.map(({ generation, timelineId, lsn }) => [walLine(generation, Number(timelineId)), lsnValue(lsn)]),
        );
        if (thresholds.size === 0) return 0;
        const { client, bucket } = this.client(await this.connection(policy));
        const prefix = `${policyPrefix(policy)}runs/wal/`;
        const records = (await this.list(client, bucket, prefix)).filter((key) => key.endsWith(".wal.json"));
        let removed = 0;
        for (const key of records) {
            const body = await this.read(client, bucket, key);
            if (body === undefined || !walSegmentExpired(policy, key, body, recoveryKey, thresholds)) continue;
            const objectKey = key.slice(0, -".wal.json".length);
            const manifest = await this.read(client, bucket, `${objectKey}.parts`);
            const parts =
                manifest === undefined ? [] : (partsManifest.safeParse(JSON.parse(manifest)).data?.parts ?? []);
            await this.deleteAll(client, bucket, [...parts.map((part) => part.key), `${objectKey}.parts`]);
            await this.deleteAll(client, bucket, [key]);
            removed++;
        }
        return removed;
    }

    /** WAL file names sort by timeline and position, so only the newest few records are read. */
    async archiveEnd(policy: Policy, recoveryKey: string, generation: number): Promise<Date | undefined> {
        const { client, bucket } = this.client(await this.connection(policy));
        const prefix = `${policyPrefix(policy)}runs/wal/${generation}/`;
        const records = (await this.list(client, bucket, prefix))
            .filter((key) => key.endsWith(".wal.json") && !key.endsWith(".history.wal.json"))
            .sort()
            .slice(-ARCHIVE_END_RECORDS);
        let end: Date | undefined;
        for (const key of records) {
            const body = await this.read(client, bucket, key);
            const at = body === undefined ? undefined : walReceivedAt(policy, generation, key, body, recoveryKey);
            if (at && (!end || at > end)) end = at;
        }
        return end;
    }

    private async connection(policy: Policy): Promise<ObjectStorageConnection> {
        return dataAccess.client.objectStorageConnection.findFirstOrThrow({
            where: { id: policy.storageConnectionId, organizationId: policy.organizationId },
        });
    }

    private async taskApp(policy: Policy, appId: string) {
        const app = await dataAccess.client.app.findFirst({
            where: { id: appId, project: { organizationId: policy.organizationId } },
            select: { previewSourceAppId: true, environment: { select: { type: true } } },
        });
        if (!app) throw new ServiceException("App not found.");
        return app;
    }

    private storageOf(connection: ObjectStorageConnection): ComputeStorage {
        const storage = computeStorageService.forConnection(connection);
        if (!storage) throw new ServiceException("Fastploy Backups is not available on this installation.");
        return storage;
    }

    private client(connection: ObjectStorageConnection) {
        const storage = this.storageOf(connection);
        return { client: computeStorageService.clientOf(storage), bucket: storage.bucket };
    }

    private async read(client: S3Client, bucket: string, key: string): Promise<string | undefined> {
        try {
            const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
            return await object.Body?.transformToString();
        } catch (error) {
            if (isNotFound(error)) return undefined;
            throw error;
        }
    }

    private async exists(client: S3Client, bucket: string, key: string): Promise<boolean> {
        try {
            await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
            return true;
        } catch (error) {
            if (isNotFound(error)) return false;
            throw error;
        }
    }

    private async list(client: S3Client, bucket: string, prefix: string): Promise<string[]> {
        const keys: string[] = [];
        let token: string | undefined;
        do {
            const page = await client.send(
                new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
            );
            for (const { Key } of page.Contents ?? []) if (Key) keys.push(Key);
            token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
        return keys;
    }

    private async deleteAll(client: S3Client, bucket: string, keys: string[]): Promise<void> {
        for (let index = 0; index < keys.length; index += DELETE_BATCH) {
            const batch = keys.slice(index, index + DELETE_BATCH).map((Key) => ({ Key }));
            const result = await client.send(
                new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: batch, Quiet: true } }),
            );
            if (result.Errors?.length)
                throw new Error(`The storage kept ${result.Errors.length} objects it was asked to delete.`);
        }
    }
}

function isNotFound(error: unknown): boolean {
    const { name, $metadata } = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    return name === "NoSuchKey" || name === "NotFound" || $metadata?.httpStatusCode === 404;
}

const backupStorageService = new BackupStorageService();
export default backupStorageService;

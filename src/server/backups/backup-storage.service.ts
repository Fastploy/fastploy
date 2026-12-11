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
import objectStorageConnectionService from "../connections/object-storage-connection.service";
import backupPolicyUtils from "./backup-policy.utils";
import { backupRunnerStorage } from "./backup-runner-storage.utils";
import { RUNNER_STORAGE_TTL_SECONDS } from "./backup-task.utils";
import { walBytesFrom } from "./restore-room.utils";
import {
    type ArchivedWalFile,
    lsnValue,
    type MissingWal,
    RECORD_SUFFIX,
    tipSegment,
    usableWal,
    type WalTip,
} from "./wal-archive.utils";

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
    parentTimelineId: z.number().int().positive().optional(),
    switchLsn: z.string().optional(),
    dataUntil: z.iso.datetime().optional(),
    hmacSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/**
 * A record says when the last commit up to its file was made, unless its stream started again and has seen none since,
 * so the newest record usually answers it.
 */
const COMMIT_RECORDS = 16;

type StoredBackup = { objectKey: string; metadataObjectKey: string; sha256: string; storedBytes: number };

/**
 * How far a Backup's archive restores: when the last commit in its usable WAL was made, undefined when that holds none
 * the Backup doesn't, and the segment missing after it though WAL behind that one was archived.
 */
type ArchiveEnd = { at?: Date; missing?: MissingWal };

type StoredObject = { key: string; at: Date };

type Policy = { id: string; organizationId: string; storageConnectionId: string };

const DELETE_BATCH = 1000;
const HEAD_CONCURRENCY = 8;

const runPrefix = (policy: Policy, runId: string) =>
    `organizations/${policy.organizationId}/backup-policies/${policy.id}/runs/${runId}/`;

const policyPrefix = (policy: Policy) => `organizations/${policy.organizationId}/backup-policies/${policy.id}/`;

/** The runner signs the record as Go's `json.Marshal` writes it with an empty signature. */
export function walRecordSigned(body: string, signature: string, recoveryKey: string): boolean {
    const unsigned = body.trim().replace(`"hmacSha256":"${signature}"`, `"hmacSha256":""`);
    if (unsigned === body.trim()) return false;
    const expected = createHmac("sha256", recoveryKey).update(unsigned).digest();
    return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

/** Its segments are replayed only from a Backup of that generation and timeline. */
const walLine = (generation: number, timelineId: number) => `${generation}/${timelineId}`;

/** The record at key, when it is the one the policy's stream signed for it. */
export function ownWalRecord(policy: Policy, generation: number, key: string, body: string, recoveryKey: string) {
    const record = parseWalRecord(body);
    if (!record || !walRecordSigned(body, record.hmacSha256, recoveryKey)) return undefined;
    const own = record.organizationId === policy.organizationId && record.policyId === policy.id;
    if (!own || record.generation !== generation || `${record.objectKey}${RECORD_SUFFIX}` !== key) return undefined;
    return record;
}

function parseWalRecord(body: string) {
    try {
        return walRecord.safeParse(JSON.parse(body)).data;
    } catch {
        return undefined;
    }
}

function walSegmentExpired(
    policy: Policy,
    key: string,
    body: string,
    recoveryKey: string,
    thresholds: Map<string, bigint | undefined>,
): boolean {
    const record = parseWalRecord(body);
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
                ttlSeconds: RUNNER_STORAGE_TTL_SECONDS,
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

    /** The WAL a restore of a Backup to its schedule's latest data replays. */
    async walBytesAfter(
        policy: Policy,
        { walGeneration, walEnd }: { walGeneration: number | null; walEnd: string | null },
    ): Promise<number> {
        if (!walGeneration || !walEnd) return 0;
        const { client, bucket } = this.client(await this.connection(policy));
        return walBytesFrom(
            await this.list(client, bucket, `${policyPrefix(policy)}runs/wal/${walGeneration}/`),
            walEnd,
        );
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

    /**
     * Only WAL listed after the segment the Backup ended in is read. A file counts with its record, its parts list and
     * its data; one whose record turns out not to be its own ends the archive as a missing one does.
     */
    async archiveEnd(policy: Policy, recoveryKey: string, generation: number, tip: WalTip): Promise<ArchiveEnd> {
        const from = tipSegment(tip);
        if (!from) return {};
        const { client, bucket } = this.client(await this.connection(policy));
        const prefix = `${policyPrefix(policy)}runs/wal/${generation}/`;
        const objects = await this.listObjects(client, bucket, prefix, `${prefix}${from}`);
        const record = async (name: string) => {
            const key = `${prefix}${name}${RECORD_SUFFIX}`;
            const body = await this.read(client, bucket, key);
            return body === undefined ? undefined : ownWalRecord(policy, generation, key, body, recoveryKey);
        };
        const files: ArchivedWalFile[] = [];
        for (const { name, receivedAt } of archivedFiles(prefix, objects)) {
            const history = name.endsWith(".history") ? await record(name) : undefined;
            files.push({
                name,
                receivedAt,
                parentTimeline: history?.parentTimelineId,
                switchLsn: history?.switchLsn,
            });
        }
        const usable = usableWal(files, tip);
        let { missing } = usable;
        for (const { name, receivedAt } of usable.files.slice(-COMMIT_RECORDS).reverse()) {
            const own = await record(name);
            if (own?.dataUntil) return { at: new Date(own.dataUntil), missing };
            if (!own) missing = { segment: name.replace(".partial", ""), since: receivedAt };
        }
        return { missing };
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
        return (await this.listObjects(client, bucket, prefix)).map(({ key }) => key);
    }

    private async listObjects(
        client: S3Client,
        bucket: string,
        prefix: string,
        after?: string,
    ): Promise<StoredObject[]> {
        const objects: StoredObject[] = [];
        let token: string | undefined;
        do {
            const page = await client.send(
                new ListObjectsV2Command({
                    Bucket: bucket,
                    Prefix: prefix,
                    StartAfter: after,
                    ContinuationToken: token,
                }),
            );
            for (const { Key, LastModified } of page.Contents ?? [])
                if (Key) objects.push({ key: Key, at: LastModified ?? new Date() });
            token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
        return objects;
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

/** The WAL files whose record, parts list and data are all listed. A WAL file is one object, as it is never larger. */
function archivedFiles(prefix: string, objects: StoredObject[]) {
    const keys = new Set(objects.map(({ key }) => key));
    return objects.flatMap(({ key, at }) => {
        if (!key.endsWith(RECORD_SUFFIX)) return [];
        const objectKey = key.slice(0, -RECORD_SUFFIX.length);
        if (!keys.has(`${objectKey}.parts`) || !keys.has(`${objectKey}.part000001`)) return [];
        return [{ name: objectKey.slice(prefix.length), receivedAt: at }];
    });
}

function isNotFound(error: unknown): boolean {
    const { name, $metadata } = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    return name === "NoSuchKey" || name === "NotFound" || $metadata?.httpStatusCode === 404;
}

const backupStorageService = new BackupStorageService();
export default backupStorageService;

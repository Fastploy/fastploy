import { type _Object, DeleteObjectsCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import type { ObjectStorageConnection } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { DELETED_BACKUPS_KEPT_MS } from "../backups/backup-policy.utils";
import { latestRows, totalsOf } from "../compute/compute-storage.utils";
import { liveChanges } from "../utils/live-changes.utils";
import {
    isRegistrySweepable,
    isSweepable,
    parseRegistryObject,
    parseRunObject,
    type RegistryObject,
    type RunObject,
} from "./fastploy-backups-sweep.utils";
import { mintR2Credentials, type R2Action, type R2ParentKey } from "./r2-temporary-credentials.utils";

export const FASTPLOY_BACKUPS_NAME = "Fastploy Backups";

/** No job deletes: the control plane does, with the platform key. */
type BackupStorageUse = "write" | "read";

export type BackupStorageAccess = {
    organizationId: string;
    policyId: string;
    /** A write credential reaches only this run, so it cannot overwrite older ones. */
    runId?: string;
    use: BackupStorageUse;
    /** Must outlast the job, including its retries. */
    ttlSeconds: number;
};

const READ: R2Action[] = ["HeadObject", "GetObject", "ListObjectsV2", "ListObjectsV1", "GetBucketLocation"];
const ACTIONS: Record<BackupStorageUse, R2Action[]> = {
    read: READ,
    write: [
        ...READ,
        "PutObject",
        "CreateMultipartUpload",
        "UploadPart",
        "CompleteMultipartUpload",
        "AbortMultipartUpload",
        "ListParts",
        "ListMultipartUploads",
    ],
};

const ALLOWANCE_BYTES_PER_SERVER = 10 * 1024 ** 3;

const policyPrefix = (organizationId: string, policyId: string) =>
    `organizations/${organizationId}/backup-policies/${policyId}/`;
const runPrefix = (organizationId: string, policyId: string, runId: string) =>
    `${policyPrefix(organizationId, policyId)}runs/${runId}/`;

/** A Compute whose storage could not be listed for this long no longer counts its last listing. */
const LISTINGS_CONSIDERED_MS = 7 * 24 * 60 * 60_000;

/** Connected ones, reachable or not. */
const COUNTED_SERVERS = ["ACTIVE", "OFFLINE"];
const DELETE_BATCH_CONCURRENCY = 4;

export type FastployBackupsUsage = { usedBytes: number; allowanceBytes: number };

type PlatformBucket = R2ParentKey & { bucket: string };

export function platformBucket(env: NodeJS.ProcessEnv = process.env): PlatformBucket | undefined {
    const accountId = env.FP_BACKUPS_R2_ACCOUNT_ID?.trim();
    const bucket = env.FP_BACKUPS_R2_BUCKET?.trim();
    const accessKeyId = env.FP_BACKUPS_R2_ACCESS_KEY_ID?.trim();
    const secretAccessKey = env.FP_BACKUPS_R2_SECRET_ACCESS_KEY?.trim();
    if (!accountId || !bucket || !accessKeyId || !secretAccessKey) return undefined;
    return {
        accountId,
        bucket,
        accessKeyId,
        secretAccessKey,
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    };
}

/** For the deletions the control plane makes itself. */
function platformStorage() {
    const platform = platformBucket();
    if (!platform) throw new ServiceException("Fastploy Backups is not available on this installation.");
    const client = new S3Client({
        region: "auto",
        endpoint: platform.endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: platform.accessKeyId, secretAccessKey: platform.secretAccessKey },
    });
    return { client, bucket: platform.bucket };
}

async function* listObjects({ client, bucket }: ReturnType<typeof platformStorage>, prefix: string) {
    let token: string | undefined;
    do {
        const page = await client.send(
            new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        );
        yield* page.Contents ?? [];
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
}

async function deleteObjects({ client, bucket }: ReturnType<typeof platformStorage>, keys: string[]) {
    // DeleteObjects takes at most 1000 keys.
    const batches = Array.from({ length: Math.ceil(keys.length / 1000) }, (_, index) =>
        keys.slice(index * 1000, (index + 1) * 1000).map((Key) => ({ Key })),
    );
    await mapConcurrent(batches, DELETE_BATCH_CONCURRENCY, async (batch) => {
        const result = await client.send(
            new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: batch, Quiet: true } }),
        );
        if (result.Errors?.length) throw new Error(`R2 kept ${result.Errors.length} objects it was asked to delete.`);
    });
}

const runObjectOf = ({ Key, LastModified }: _Object) =>
    Key && LastModified ? parseRunObject(Key, LastModified) : undefined;
const registryObjectOf = ({ Key, LastModified }: _Object) =>
    Key && LastModified ? parseRegistryObject(Key, LastModified) : undefined;

async function sweepState(objects: RunObject[], registries: RegistryObject[]) {
    const ids = (field: "policyId" | "runId") => [...new Set(objects.map((object) => object[field]))];
    const organizationIds = [...new Set([...objects, ...registries].map((object) => object.organizationId))];
    const computeIds = [...new Set(registries.map((object) => object.computeId))];
    const client = dataAccess.client;
    const [organizations, computes, policies, runs] = await Promise.all([
        client.organization.findMany({ where: { id: { in: organizationIds } }, select: { id: true } }),
        client.compute.findMany({ where: { id: { in: computeIds } }, select: { id: true } }),
        client.backupPolicy.findMany({
            where: { id: { in: ids("policyId") } },
            select: { id: true, deletedAt: true },
        }),
        client.backupRun.findMany({
            where: { id: { in: ids("runId") } },
            select: { id: true, status: true, artifact: { select: { deletedAt: true } } },
        }),
    ]);
    return {
        organizations: new Set(organizations.map(({ id }) => id)),
        computes: new Set(computes.map(({ id }) => id)),
        policies: new Map(policies.map(({ id, deletedAt }) => [id, { deletedAt }])),
        runs: new Map(
            runs.map(({ id, status, artifact }) => [id, { status, artifactDeleted: Boolean(artifact?.deletedAt) }]),
        ),
    };
}

/**
 * Below each Organization's prefix, without any key of the Organization's. A backup job's credential can add its own
 * run and nothing else; only the control plane deletes, so a Server that is taken over can neither overwrite nor erase
 * a backup.
 */
class FastployBackupsService {
    available(): boolean {
        return platformBucket() !== undefined;
    }

    /** Created on first use. */
    async ensure(organizationId: string): Promise<ObjectStorageConnection | undefined> {
        const platform = platformBucket();
        if (!platform) return undefined;
        const existing = await dataAccess.client.objectStorageConnection.findFirst({
            where: { organizationId, managed: true },
        });
        if (existing) return existing;
        try {
            return await dataAccess.client.objectStorageConnection.create({
                data: {
                    organizationId,
                    name: FASTPLOY_BACKUPS_NAME,
                    managed: true,
                    bucketName: platform.bucket,
                    endpoint: platform.endpoint,
                    region: "auto",
                    usePathStyle: true,
                    encryptedAccessKeyId: "",
                    encryptedSecretKey: "",
                },
            });
        } catch (error) {
            // Another request created it first.
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
            return dataAccess.client.objectStorageConnection.findFirstOrThrow({
                where: { organizationId, managed: true },
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "connections" });
        }
    }

    /**
     * Includes the WAL Continuous PostgreSQL streams there, as the daily listing found it; registry layers do not
     * count. Deleted backups and those of deleted schedules no longer count; an Organization always has one Server's
     * allowance.
     */
    async usage(organizationId: string, now = new Date()): Promise<FastployBackupsUsage> {
        const [stored, wal, servers] = await Promise.all([
            dataAccess.client.backupArtifact.aggregate({
                where: {
                    deletedAt: null,
                    run: { organizationId, policy: { deletedAt: null, storageConnection: { managed: true } } },
                },
                _sum: { sizeBytes: true },
            }),
            dataAccess.client.computeStorageUsage.findMany({
                where: {
                    compute: { organizationId },
                    consumer: "WAL",
                    storageConnectionId: null,
                    day: { gte: new Date(now.getTime() - LISTINGS_CONSIDERED_MS) },
                },
                select: { computeId: true, day: true, consumer: true, bytes: true, measuredAt: true },
            }),
            dataAccess.client.computeNode.count({
                where: { status: { in: COUNTED_SERVERS }, compute: { organizationId } },
            }),
        ]);
        return {
            usedBytes: Number(stored._sum.sizeBytes ?? 0) + totalsOf(latestRows(wal)).walBytes,
            allowanceBytes: Math.max(servers, 1) * ALLOWANCE_BYTES_PER_SERVER,
        };
    }

    credentials({ organizationId, policyId, runId, use, ttlSeconds }: BackupStorageAccess) {
        const platform = platformBucket();
        if (!platform) throw new ServiceException("Fastploy Backups is not available on this installation.");
        if (use === "write" && !runId) throw new Error("A backup's credential names the run it writes.");
        return mintR2Credentials(platform, {
            bucket: platform.bucket,
            actions: ACTIONS[use],
            prefixes: [runId ? runPrefix(organizationId, policyId, runId) : policyPrefix(organizationId, policyId)],
            ttlSeconds,
        });
    }

    /** Runs daily; returns how many objects it deleted. */
    async sweep(now = new Date()): Promise<number> {
        if (!this.available()) return 0;
        const storage = platformStorage();
        const objects: RunObject[] = [];
        const registries: RegistryObject[] = [];
        for await (const listed of listObjects(storage, "organizations/")) {
            const object = runObjectOf(listed);
            const image = object ? undefined : registryObjectOf(listed);
            if (object) objects.push(object);
            if (image) registries.push(image);
        }
        const state = await sweepState(objects, registries);
        const expired = [
            ...objects.filter((object) => isSweepable(object, state, now)),
            ...registries.filter((object) => isRegistrySweepable(object, state, now)),
        ];
        await deleteObjects(
            storage,
            expired.map(({ key }) => key),
        );
        await dataAccess.client.backupArtifact.updateMany({
            where: {
                deletedAt: null,
                run: {
                    policy: {
                        deletedAt: { lt: new Date(now.getTime() - DELETED_BACKUPS_KEPT_MS) },
                        storageConnection: { managed: true },
                    },
                },
            },
            data: { deletedAt: now, deletionStatus: "COMPLETED" },
        });
        return expired.length;
    }
}

const fastployBackupsService = new FastployBackupsService();
export default fastployBackupsService;

import { createHash } from "node:crypto";
import type { StorageScoping } from "@/shared/utils/storage-scoping.utils";
import type { R2Action } from "../connections/r2-temporary-credentials.utils";

export type StorageConsumer = "REGISTRY" | "WAL" | "BACKUP" | "RESTORE";

export type StorageLocation = {
    bucket: string;
    /** An origin such as `https://<account>.r2.cloudflarestorage.com`. */
    endpoint: string;
    region: string;
    pathStyle: boolean;
};

/** `expiresAt` is absent for a bucket's own key. */
export type MintedCredential = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    expiresAt?: Date;
};

const HOUR_MS = 60 * 60_000;
/** R2 signs its credentials locally, so they outlive a control-plane outage of up to three days. */
export const R2_TTL_SECONDS = 72 * 3600;
/** The longest `GetFederationToken` gives. */
export const FEDERATION_TTL_SECONDS = 36 * 3600;
/** The longest `AssumeRole` gives, once the role allows it (its MaxSessionDuration). */
export const ASSUME_ROLE_TTL_SECONDS = 12 * 3600;
/** A credential is minted again every 12 hours, or after a third of its life when that is shorter. */
const ROTATION_MS = 12 * HOUR_MS;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * A new parent key, such as Fastploy's after a rotation, makes every credential due. The fingerprint is a hash of the
 * secret's hash: it names the key, never reveals it.
 */
export function storageRevision(
    storage: StorageLocation & {
        prefix: string;
        scoping: StorageScoping;
        roleArn: string | null;
        key: { accessKeyId: string; secretAccessKey: string };
    },
): string {
    const fields = [
        storage.endpoint,
        storage.bucket,
        storage.region,
        storage.pathStyle,
        storage.scoping,
        storage.roleArn ?? "",
        storage.prefix,
        storage.key.accessKeyId,
        sha256(storage.key.secretAccessKey),
    ];
    return sha256(fields.join("\n")).slice(0, 16);
}

/**
 * A bucket's own key reaches, and deletes, the whole bucket: only a Production App that is not a preview may hold one.
 */
export const mayHoldBucketKey = (app: { previewSourceAppId?: string | null; environment: { type: string } }) =>
    app.environment.type === "PRODUCTION" && !app.previewSourceAppId;

export const registryPrefix = (organizationId: string, computeId: string) =>
    `organizations/${organizationId}/computes/${computeId}/registry/`;

export const walCredentialPrefix = (walPrefix: string) => `${walPrefix.replace(/\/$/, "")}/`;

/** Barman's and the registry's S3 clients check the bucket exists (HeadBucket) first, and fail on a 403. */
const R2_READ: R2Action[] = [
    "HeadBucket",
    "HeadObject",
    "GetObject",
    "GetBucketLocation",
    "ListObjectsV1",
    "ListObjectsV2",
];
/** The WAL stream adds its own segments, with multipart uploads it never resumes, and deletes nothing. */
const R2_WAL: R2Action[] = [
    ...R2_READ,
    "PutObject",
    "CreateMultipartUpload",
    "UploadPart",
    "CompleteMultipartUpload",
    "AbortMultipartUpload",
    "ListParts",
];
/**
 * The registry also deletes, for garbage collection; moves each finished upload into place, which S3 does with a copy;
 * and resumes a chunked upload by listing the multipart uploads.
 */
const R2_REGISTRY: R2Action[] = [
    ...R2_WAL,
    "DeleteObject",
    "DeleteObjects",
    "ListMultipartUploads",
    "CopyObject",
    "UploadPartCopy",
];

const R2_ACTIONS: Record<StorageConsumer, R2Action[]> = {
    REGISTRY: R2_REGISTRY,
    WAL: R2_WAL,
    BACKUP: R2_WAL,
    RESTORE: R2_READ,
};

export const r2ActionsOf = (consumer: StorageConsumer): R2Action[] => R2_ACTIONS[consumer];

/**
 * S3 cannot limit listing multipart uploads to a prefix, so only the registry may list them: their keys, never an
 * object. `s3:HeadBucket` lets a client check the bucket on MinIO.
 */
export function sessionPolicy(bucket: string, prefix: string, consumer: StorageConsumer): string {
    const bucketArn = `arn:aws:s3:::${bucket}`;
    const objectActions =
        consumer === "RESTORE"
            ? ["s3:GetObject"]
            : ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"];
    const statements: object[] = [
        {
            Effect: "Allow",
            Action: ["s3:ListBucket"],
            Resource: [bucketArn],
            Condition: { StringLike: { "s3:prefix": [`${prefix}*`] } },
        },
        { Effect: "Allow", Action: ["s3:GetBucketLocation", "s3:HeadBucket"], Resource: [bucketArn] },
        {
            Effect: "Allow",
            Action: consumer === "REGISTRY" ? [...objectActions, "s3:DeleteObject"] : objectActions,
            Resource: [`${bucketArn}/${prefix}*`],
        },
    ];
    if (consumer === "REGISTRY")
        statements.push({ Effect: "Allow", Action: ["s3:ListBucketMultipartUploads"], Resource: [bucketArn] });
    return JSON.stringify({ Version: "2012-10-17", Statement: statements });
}

type Minted = { mintedAt: Date | null; expiresAt: Date | null };

/** A third of its life, at most 12 hours. */
export function rotationDue(credential: Minted, now: Date): boolean {
    if (!credential.mintedAt) return true;
    if (!credential.expiresAt) return false;
    const life = credential.expiresAt.getTime() - credential.mintedAt.getTime();
    return now.getTime() - credential.mintedAt.getTime() >= Math.min(ROTATION_MS, life / 3);
}

/**
 * Less than half its life is left, so Fastploy missed at least one rotation: about a day and a half for R2's 72 hours.
 */
export function expiringSoon(credential: Minted, now: Date): boolean {
    if (!credential.mintedAt || !credential.expiresAt) return false;
    const life = credential.expiresAt.getTime() - credential.mintedAt.getTime();
    return credential.expiresAt.getTime() - now.getTime() < life / 2;
}

const CONSUMER_NAMES: Record<StorageConsumer, string> = {
    REGISTRY: "its image registry",
    WAL: "its PostgreSQL WAL streams",
    BACKUP: "its Backups",
    RESTORE: "its restores",
};

export function describeConsumers(credentials: { consumer: string }[]): string {
    const names = [...new Set(credentials.map(({ consumer }) => CONSUMER_NAMES[consumer as StorageConsumer]))];
    return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
}

export type StorageUsageTotals = {
    imagesBytes: number;
    walBytes: number;
    measuredAt: Date;
};

type UsageRow = { computeId: string; day: Date; consumer: string; bytes: bigint; measuredAt: Date };

/** A listing lists all of a Compute's prefixes at once. */
export function latestRows<T extends UsageRow>(rows: T[]): T[] {
    const latestDay = new Map<string, number>();
    for (const { computeId, day } of rows)
        latestDay.set(computeId, Math.max(latestDay.get(computeId) ?? 0, day.getTime()));
    return rows.filter(({ computeId, day }) => day.getTime() === latestDay.get(computeId));
}

export function totalsOf(rows: UsageRow[]): StorageUsageTotals {
    const totals: StorageUsageTotals = { imagesBytes: 0, walBytes: 0, measuredAt: new Date(0) };
    for (const { consumer, bytes, measuredAt } of rows) {
        if (consumer === "REGISTRY") totals.imagesBytes += Number(bytes);
        else totals.walBytes += Number(bytes);
        if (measuredAt > totals.measuredAt) totals.measuredAt = measuredAt;
    }
    return totals;
}

import { endpointUrl, r2AccountOf, scopingOf } from "@/shared/utils/storage-scoping.utils";
import {
    describeConsumers,
    expiringSoon,
    latestRows,
    r2ActionsOf,
    registryPrefix,
    rotationDue,
    sessionPolicy,
    storageRevision,
    totalsOf,
    walCredentialPrefix,
} from "./compute-storage.utils";

const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.parse("2026-12-02T00:00:00Z") + hours * HOUR);
const ACCOUNT = "0123456789abcdef0123456789abcdef";

it("gives the registry its Compute's folder and a WAL stream its policy's, each a folder no other one starts", () => {
    expect(registryPrefix("org-1", "compute-1")).toBe("organizations/org-1/computes/compute-1/registry/");
    const wal = walCredentialPrefix("organizations/org-1/backup-policies/p-1/runs/wal");
    expect(wal).toBe("organizations/org-1/backup-policies/p-1/runs/wal/");
    expect(walCredentialPrefix(wal)).toBe(wal);
    // The trailing slash keeps p-1 from reaching p-10.
    expect(walCredentialPrefix("organizations/org-1/backup-policies/p-10/runs/wal").startsWith(wal)).toBe(false);
});

it("scopes R2 by signing, Amazon S3 and a named role by STS, and any other bucket by its own key", () => {
    expect(r2AccountOf(`https://${ACCOUNT}.eu.r2.cloudflarestorage.com`)).toBe(ACCOUNT);
    expect(r2AccountOf("https://s3.amazonaws.com")).toBeUndefined();
    expect(scopingOf({ endpoint: `${ACCOUNT}.r2.cloudflarestorage.com`, roleArn: null })).toBe("R2");
    expect(scopingOf({ endpoint: "https://s3.eu-central-1.amazonaws.com", roleArn: null })).toBe("STS");
    expect(scopingOf({ endpoint: "http://minio.example.com:9000", roleArn: "arn:minio:iam:::role/x" })).toBe("STS");
    expect(scopingOf({ endpoint: "https://storage.example.com", roleArn: null })).toBe("KEY");
    expect(endpointUrl("s3.example.com").origin).toBe("https://s3.example.com");
});

it("names what a credential was minted for, so another bucket, role, prefix or key makes it due, never its secret", () => {
    const storage = {
        bucket: "b",
        endpoint: "https://s3.example.com",
        region: "eu",
        pathStyle: true,
        prefix: "p/",
        scoping: "STS" as const,
        roleArn: null,
        key: { accessKeyId: "AK", secretAccessKey: "very-secret" },
    };
    const revision = storageRevision(storage);
    expect(revision).toMatch(/^[a-f0-9]{16}$/);
    expect(storageRevision({ ...storage })).toBe(revision);
    for (const changed of [
        { bucket: "c" },
        { roleArn: "arn:aws:iam::1:role/r" },
        { prefix: "q/" },
        { key: { accessKeyId: "AK", secretAccessKey: "rotated" } },
    ])
        expect(storageRevision({ ...storage, ...changed })).not.toBe(revision);
});

it("lets only the registry delete, copy and list uploads on R2; a WAL stream only adds", () => {
    expect(r2ActionsOf("REGISTRY")).toEqual(
        expect.arrayContaining(["HeadBucket", "DeleteObject", "CopyObject", "ListMultipartUploads", "PutObject"]),
    );
    const wal = r2ActionsOf("WAL");
    expect(wal).toEqual(expect.arrayContaining(["HeadBucket", "ListObjectsV2", "PutObject", "UploadPart"]));
    for (const action of ["DeleteObject", "DeleteObjects", "CopyObject", "ListMultipartUploads"] as const)
        expect(wal).not.toContain(action);
});

it("limits an STS session to listing, reading and writing its own prefix, with deletes for the registry only", () => {
    const wal = JSON.parse(sessionPolicy("bucket", "org/wal/", "WAL")) as {
        Statement: { Action: string[]; Resource: string[]; Condition?: unknown }[];
    };
    expect(wal.Statement[0]).toEqual({
        Effect: "Allow",
        Action: ["s3:ListBucket"],
        Resource: ["arn:aws:s3:::bucket"],
        Condition: { StringLike: { "s3:prefix": ["org/wal/*"] } },
    });
    expect(wal.Statement[2]?.Resource).toEqual(["arn:aws:s3:::bucket/org/wal/*"]);
    expect(wal.Statement.flatMap(({ Action }) => Action)).not.toContain("s3:DeleteObject");
    expect(wal.Statement).toHaveLength(3);
    const registry = JSON.parse(sessionPolicy("bucket", "org/registry/", "REGISTRY")) as typeof wal;
    expect(registry.Statement[2]?.Action).toContain("s3:DeleteObject");
    expect(registry.Statement[3]).toEqual({
        Effect: "Allow",
        Action: ["s3:ListBucketMultipartUploads"],
        Resource: ["arn:aws:s3:::bucket"],
    });
});

it("lets a Backup's run write without deleting, and a restore only read", () => {
    expect(r2ActionsOf("BACKUP")).toEqual(r2ActionsOf("WAL"));
    const restore = r2ActionsOf("RESTORE");
    expect(restore).toEqual(expect.arrayContaining(["HeadBucket", "GetObject", "ListObjectsV2"]));
    for (const action of ["PutObject", "UploadPart", "DeleteObject", "DeleteObjects", "CopyObject"] as const)
        expect(restore).not.toContain(action);

    type Policy = { Statement: { Action: string[] }[] };
    const backup = JSON.parse(sessionPolicy("bucket", "org/runs/run-1/", "BACKUP")) as Policy;
    expect(backup.Statement[2]?.Action).toContain("s3:PutObject");
    expect(backup.Statement.flatMap(({ Action }) => Action)).not.toContain("s3:DeleteObject");
    const read = JSON.parse(sessionPolicy("bucket", "org/policy/", "RESTORE")) as Policy;
    expect(read.Statement[2]?.Action).toEqual(["s3:GetObject"]);
});

describe("rotation", () => {
    it("mints an R2 credential again every 12 hours, and a shorter-lived one after a third of its life", () => {
        const r2 = { mintedAt: at(0), expiresAt: at(72) };
        expect(rotationDue(r2, at(11.9))).toBe(false);
        expect(rotationDue(r2, at(12))).toBe(true);
        const assumedRole = { mintedAt: at(0), expiresAt: at(12) };
        expect(rotationDue(assumedRole, at(3.9))).toBe(false);
        expect(rotationDue(assumedRole, at(4))).toBe(true);
    });

    it("mints a credential never minted at once, and a bucket's own key only when it changes", () => {
        expect(rotationDue({ mintedAt: null, expiresAt: null }, at(0))).toBe(true);
        expect(rotationDue({ mintedAt: at(0), expiresAt: null }, at(1000))).toBe(false);
    });

    it("warns once less than half a credential's life is left unrenewed, never for a bucket's own key", () => {
        const r2 = { mintedAt: at(0), expiresAt: at(72) };
        expect(expiringSoon(r2, at(36))).toBe(false);
        expect(expiringSoon(r2, at(36.1))).toBe(true);
        expect(expiringSoon({ mintedAt: at(0), expiresAt: null }, at(1000))).toBe(false);
        expect(expiringSoon({ mintedAt: null, expiresAt: null }, at(0))).toBe(false);
    });

    it("names each consumer whose credential expires once", () => {
        expect(describeConsumers([{ consumer: "REGISTRY" }])).toBe("its image registry");
        expect(describeConsumers([{ consumer: "WAL" }, { consumer: "REGISTRY" }, { consumer: "WAL" }])).toBe(
            "its PostgreSQL WAL streams and its image registry",
        );
    });
});

it("sums each Compute's latest listing into images and WAL, whatever the rows' order", () => {
    const row = (computeId: string, day: string, consumer: string, bytes: number, time = "04:40") => ({
        computeId,
        day: new Date(day),
        consumer,
        bytes: BigInt(bytes),
        measuredAt: new Date(`${day}T${time}:00Z`),
    });
    const latest = latestRows([
        row("compute-1", "2026-12-01", "REGISTRY", 999),
        row("compute-1", "2026-12-02", "REGISTRY", 100),
        row("compute-1", "2026-12-02", "WAL", 20),
        row("compute-1", "2026-12-02", "WAL", 30, "04:41"),
        row("compute-2", "2026-11-30", "WAL", 7),
    ]);
    expect(totalsOf(latest.filter(({ computeId }) => computeId === "compute-1"))).toEqual({
        imagesBytes: 100,
        walBytes: 50,
        measuredAt: new Date("2026-12-02T04:41:00Z"),
    });
    expect(totalsOf(latest.filter(({ computeId }) => computeId === "compute-2"))).toMatchObject({
        imagesBytes: 0,
        walBytes: 7,
    });
});

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";

const mocks = vi.hoisted(() => ({
    findConnection: vi.fn(),
    findApp: vi.fn(),
    getCredentials: vi.fn(),
    mint: vi.fn(),
    objects: new Map<string, string>(),
    deleted: [] as string[],
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            objectStorageConnection: { findFirstOrThrow: mocks.findConnection },
            app: { findFirst: mocks.findApp },
        },
    },
}));
vi.mock("../connections/object-storage-connection.service", () => ({
    default: { getCredentials: mocks.getCredentials },
}));
vi.mock("../compute/compute-storage.service", () => ({
    default: {
        // A connection that names a role mints with STS; any other bucket on a plain S3 endpoint has only its key.
        forConnection: ({ roleArn }: { roleArn: string | null }) => ({
            bucket: "backups",
            scoping: roleArn ? "STS" : "KEY",
        }),
        mint: mocks.mint,
        clientOf: () => ({ send: fakeS3 }),
    },
}));

async function fakeS3(command: unknown) {
    if (command instanceof GetObjectCommand) return getObject(command.input.Key ?? "");
    if (command instanceof HeadObjectCommand) return headObject(command.input.Key ?? "");
    if (command instanceof ListObjectsV2Command) {
        const keys = [...mocks.objects.keys()].filter((key) => key.startsWith(command.input.Prefix ?? ""));
        return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false };
    }
    if (command instanceof DeleteObjectsCommand) return deleteObjects(command.input.Delete?.Objects ?? []);
    throw new Error("unexpected command");
}

function getObject(key: string) {
    const body = mocks.objects.get(key);
    if (body === undefined) throw Object.assign(new Error("not found"), { name: "NoSuchKey" });
    return { Body: { transformToString: async () => body } };
}

function headObject(key: string) {
    if (!mocks.objects.has(key)) throw Object.assign(new Error(), { name: "NotFound" });
    return {};
}

function deleteObjects(objects: { Key?: string }[]) {
    for (const { Key } of objects) {
        if (!Key) continue;
        mocks.deleted.push(Key);
        mocks.objects.delete(Key);
    }
    return {};
}

import backupStorageService, { lsnValue, walReceivedAt, walRecordSigned } from "./backup-storage.service";

const policy = { id: "policy-1", organizationId: "organization-1", storageConnectionId: "storage-1" };
const runPrefix = "organizations/organization-1/backup-policies/policy-1/runs";
const sha = "a".repeat(64);

function storeBackup(runId: string, parts: Array<{ key: string; size: number }>, totalSize: number) {
    const objectKey = `${runPrefix}/${runId}/artifact.data`;
    mocks.objects.set(`${objectKey}.parts`, JSON.stringify({ version: 1, totalSize, sha256: sha, parts }));
    for (const { key } of parts) mocks.objects.set(key, "part");
    mocks.objects.set(`${runPrefix}/${runId}/metadata.json`, "{}");
    return { objectKey, metadataObjectKey: `${runPrefix}/${runId}/metadata.json`, sha256: sha, storedBytes: totalSize };
}

/** Go's JSON with the HMAC of it with an empty signature. */
function walRecord(fields: {
    fileName: string;
    endLsn: string;
    timelineId?: number;
    policyId?: string;
    generation?: number;
}) {
    const generation = fields.generation ?? 1;
    const objectKey = `${runPrefix}/wal/${generation}/${fields.fileName}`;
    const unsigned = JSON.stringify({
        version: 2,
        organizationId: "organization-1",
        policyId: fields.policyId ?? "policy-1",
        generation,
        objectKey,
        fileName: fields.fileName,
        timelineId: fields.timelineId ?? 1,
        endLsn: fields.endLsn,
        hmacSha256: "",
    });
    const signature = createHmac("sha256", "recovery-key").update(unsigned).digest("hex");
    mocks.objects.set(`${objectKey}.wal.json`, unsigned.replace('"hmacSha256":""', `"hmacSha256":"${signature}"`));
    mocks.objects.set(
        `${objectKey}.parts`,
        JSON.stringify({ version: 1, totalSize: 4, sha256: sha, parts: [{ key: `${objectKey}.part-0`, size: 4 }] }),
    );
    mocks.objects.set(`${objectKey}.part-0`, "wal!");
    return objectKey;
}

function streamedWal(fileName: string, receivedAt: string, generation = 2, recoveryKey = "recovery-key") {
    const objectKey = `${runPrefix}/wal/${generation}/${fileName}`;
    const unsigned = JSON.stringify({
        version: 2,
        organizationId: "organization-1",
        policyId: "policy-1",
        generation,
        objectKey,
        fileName,
        timelineId: 2,
        receivedAt,
        hmacSha256: "",
    });
    const signature = createHmac("sha256", recoveryKey).update(unsigned).digest("hex");
    mocks.objects.set(`${objectKey}.wal.json`, unsigned.replace('"hmacSha256":""', `"hmacSha256":"${signature}"`));
}

describe("BackupStorageService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.objects.clear();
        mocks.deleted.length = 0;
        mocks.findConnection.mockResolvedValue({
            id: "storage-1",
            name: "Offsite",
            managed: false,
            roleArn: "arn:aws:iam::123456789012:role/fastploy",
            endpoint: "https://storage.example.com",
            region: "auto",
            bucketName: "backups",
            usePathStyle: false,
            storageClass: null,
        });
        mocks.mint.mockResolvedValue({
            accessKeyId: "minted",
            secretAccessKey: "minted-secret",
            sessionToken: "token",
        });
    });

    describe("credentials of a run", () => {
        it("lets a Backup write its own run's objects only", async () => {
            const storage = await backupStorageService.runCredentials(policy, "BACKUP", "run-1", "app-1");

            expect(mocks.mint).toHaveBeenCalledWith(
                expect.objectContaining({ bucket: "backups" }),
                "BACKUP",
                "run-1",
                `${runPrefix}/run-1/`,
            );
            expect(storage).toMatchObject({ accessKey: "minted", secretKey: "minted-secret", sessionToken: "token" });
        });

        it("lets a restore read the schedule's Backups", async () => {
            await backupStorageService.runCredentials(policy, "RESTORE", "restore-1", "app-1");

            expect(mocks.mint).toHaveBeenCalledWith(
                expect.objectContaining({ bucket: "backups" }),
                "RESTORE",
                "restore-1",
                "organizations/organization-1/backup-policies/policy-1/",
            );
        });

        it.each([
            ["BACKUP", { runId: "run-1", use: "write" }],
            ["RESTORE", { use: "read" }],
        ] as const)(
            "asks Fastploy Backups for a %s credential limited the same way, until the run's deadline",
            async (consumer, limits) => {
                mocks.findConnection.mockResolvedValue({ id: "storage-1", managed: true });
                mocks.getCredentials.mockResolvedValue({
                    endpoint: "https://r2.example.com",
                    region: "auto",
                    bucketName: "fastploy-backups",
                    accessKeyId: "access",
                    secretKey: "secret",
                    sessionToken: "session",
                    usePathStyle: false,
                    storageClass: null,
                });

                await backupStorageService.runCredentials(policy, consumer, "run-1", "app-1");

                expect(mocks.getCredentials).toHaveBeenCalledWith("organization-1", "storage-1", {
                    policyId: "policy-1",
                    ...limits,
                    ttlSeconds: 24 * 3600 + 15 * 60,
                });
                expect(mocks.mint).not.toHaveBeenCalled();
            },
        );

        describe("on a bucket that can mint no limited credential (KEY)", () => {
            const production = { previewSourceAppId: null, environment: { type: "PRODUCTION" } };
            beforeEach(() => {
                mocks.findConnection.mockResolvedValue({
                    id: "storage-1",
                    name: "Offsite",
                    managed: false,
                    roleArn: null,
                    endpoint: "https://storage.example.com",
                    region: "auto",
                    bucketName: "backups",
                    usePathStyle: false,
                    storageClass: null,
                });
                mocks.mint.mockResolvedValue({ accessKeyId: "bucket-key", secretAccessKey: "bucket-secret" });
            });

            it.each(["BACKUP", "RESTORE"] as const)(
                "gives a %s of a Production App the bucket's key",
                async (consumer) => {
                    mocks.findApp.mockResolvedValue(production);

                    const storage = await backupStorageService.runCredentials(policy, consumer, "run-1", "app-1");

                    expect(mocks.findApp).toHaveBeenCalledWith({
                        where: { id: "app-1", project: { organizationId: "organization-1" } },
                        select: { previewSourceAppId: true, environment: { select: { type: true } } },
                    });
                    expect(storage).toMatchObject({ accessKey: "bucket-key", secretKey: "bucket-secret" });
                },
            );

            it.each([
                ["a Staging App", { previewSourceAppId: null, environment: { type: "STAGING" } }],
                ["a Preview Environment's App", { previewSourceAppId: null, environment: { type: "PREVIEW" } }],
                ["a preview", { previewSourceAppId: "app-0", environment: { type: "PRODUCTION" } }],
            ])("refuses the task of %s, minting nothing", async (_name, app) => {
                mocks.findApp.mockResolvedValue(app);

                for (const consumer of ["BACKUP", "RESTORE"] as const)
                    await expect(
                        backupStorageService.runCredentials(policy, consumer, "run-1", "app-2"),
                    ).rejects.toThrow(
                        "The key of Offsite reaches its whole bucket, so only Production Environments back up to it and restore from it.",
                    );
                expect(mocks.mint).not.toHaveBeenCalled();
            });

            it("refuses an App of another Organization", async () => {
                mocks.findApp.mockResolvedValue(null);

                await expect(backupStorageService.runCredentials(policy, "RESTORE", "run-1", "app-9")).rejects.toThrow(
                    "App not found.",
                );
                expect(mocks.mint).not.toHaveBeenCalled();
            });
        });

        it("mints a limited credential for any Environment's App without reading it", async () => {
            await backupStorageService.runCredentials(policy, "BACKUP", "run-1", "app-2");

            expect(mocks.findApp).not.toHaveBeenCalled();
            expect(mocks.mint).toHaveBeenCalled();
        });
    });

    describe("confirming what a runner stored", () => {
        it("confirms a Backup whose parts, size, hash and metadata are all there", async () => {
            const stored = storeBackup(
                "run-1",
                [
                    { key: `${runPrefix}/run-1/artifact.data.part-0`, size: 6 },
                    { key: `${runPrefix}/run-1/artifact.data.part-1`, size: 4 },
                ],
                10,
            );

            await expect(backupStorageService.unconfirmed(policy, stored)).resolves.toBeUndefined();
        });

        it("refuses a partial dump that never wrote its parts list", async () => {
            const stored = storeBackup("run-1", [{ key: `${runPrefix}/run-1/artifact.data.part-0`, size: 10 }], 10);
            mocks.objects.delete(`${stored.objectKey}.parts`);

            await expect(backupStorageService.unconfirmed(policy, stored)).resolves.toBe(
                "The Backup's parts list is missing from its storage.",
            );
        });

        it("refuses a Backup whose size or hash differs from the runner's report", async () => {
            const stored = storeBackup("run-1", [{ key: `${runPrefix}/run-1/artifact.data.part-0`, size: 10 }], 10);

            await expect(backupStorageService.unconfirmed(policy, { ...stored, storedBytes: 11 })).resolves.toBe(
                "The Backup in its storage differs from what the runner reported.",
            );
            await expect(backupStorageService.unconfirmed(policy, { ...stored, sha256: "b".repeat(64) })).resolves.toBe(
                "The Backup in its storage differs from what the runner reported.",
            );
        });

        it("refuses parts that do not add up, a missing part, or missing metadata", async () => {
            const short = storeBackup("run-1", [{ key: `${runPrefix}/run-1/artifact.data.part-0`, size: 9 }], 10);
            await expect(backupStorageService.unconfirmed(policy, short)).resolves.toBe(
                "The Backup's parts in its storage do not add up to its size.",
            );

            const stored = storeBackup("run-2", [{ key: `${runPrefix}/run-2/artifact.data.part-0`, size: 10 }], 10);
            mocks.objects.delete(`${runPrefix}/run-2/artifact.data.part-0`);
            await expect(backupStorageService.unconfirmed(policy, stored)).resolves.toBe(
                "Part of the Backup is missing from its storage.",
            );

            const noMetadata = storeBackup("run-3", [{ key: `${runPrefix}/run-3/artifact.data.part-0`, size: 10 }], 10);
            mocks.objects.delete(noMetadata.metadataObjectKey);
            await expect(backupStorageService.unconfirmed(policy, noMetadata)).resolves.toBe(
                "Part of the Backup is missing from its storage.",
            );
        });
    });

    it("deletes every object of one run and nothing of another", async () => {
        storeBackup("run-1", [{ key: `${runPrefix}/run-1/artifact.data.part-0`, size: 10 }], 10);
        storeBackup("run-10", [{ key: `${runPrefix}/run-10/artifact.data.part-0`, size: 10 }], 10);

        await backupStorageService.removeRun(policy, "run-1");

        expect(mocks.deleted.sort()).toEqual(
            [
                `${runPrefix}/run-1/artifact.data.part-0`,
                `${runPrefix}/run-1/artifact.data.parts`,
                `${runPrefix}/run-1/metadata.json`,
            ].sort(),
        );
        expect([...mocks.objects.keys()].every((key) => key.startsWith(`${runPrefix}/run-10/`))).toBe(true);
    });

    describe("WAL no kept Backup needs", () => {
        it("deletes signed segments that end before the oldest kept Backup on their timeline", async () => {
            const old = walRecord({ fileName: "000000010000000000000003", endLsn: "0/04000000" });
            const needed = walRecord({ fileName: "000000010000000000000005", endLsn: "0/06000000" });
            const otherTimeline = walRecord({
                fileName: "000000020000000000000003",
                endLsn: "0/04000000",
                timelineId: 2,
            });

            const removed = await backupStorageService.removeWal(policy, "recovery-key", [
                { generation: 1, timelineId: "1", lsn: "0/5000000" },
            ]);

            expect(removed).toBe(1);
            expect(mocks.deleted).toEqual([`${old}.part-0`, `${old}.parts`, `${old}.wal.json`]);
            expect(mocks.objects.has(`${needed}.wal.json`)).toBe(true);
            expect(mocks.objects.has(`${otherTimeline}.wal.json`)).toBe(true);
        });

        it("deletes a segment as the runner records it (backup-runner testdata/wal-record.golden)", async () => {
            const body = readFileSync("backup-runner/internal/physicalpostgres/testdata/wal-record.golden", "utf8");
            const { objectKey } = JSON.parse(body) as { objectKey: string };
            mocks.objects.set(`${objectKey}.wal.json`, body);
            mocks.objects.set(
                `${objectKey}.parts`,
                JSON.stringify({
                    version: 1,
                    totalSize: 4,
                    sha256: sha,
                    parts: [{ key: `${objectKey}.part-0`, size: 4 }],
                }),
            );
            mocks.objects.set(`${objectKey}.part-0`, "wal");

            const removed = await backupStorageService.removeWal(
                { id: "policy-a", organizationId: "org-a", storageConnectionId: "storage-1" },
                "recovery-key",
                [{ generation: 1, timelineId: "1", lsn: "0/5000000" }],
            );

            expect(removed).toBe(1);
            expect(mocks.objects.has(`${objectKey}.wal.json`)).toBe(false);
        });

        it("keeps another generation's segments, which the kept Backups of this one do not replay", async () => {
            const older = walRecord({ fileName: "000000010000000000000003", endLsn: "0/04000000", generation: 2 });

            const removed = await backupStorageService.removeWal(policy, "recovery-key", [
                { generation: 1, timelineId: "1", lsn: "0/5000000" },
            ]);

            expect(removed).toBe(0);
            expect(mocks.objects.has(`${older}.wal.json`)).toBe(true);
        });

        it("leaves a record whose signature does not hold, or that names another schedule", async () => {
            const forged = walRecord({ fileName: "000000010000000000000003", endLsn: "0/04000000" });
            const body = mocks.objects.get(`${forged}.wal.json`) ?? "";
            mocks.objects.set(`${forged}.wal.json`, body.replace('"endLsn":"0/04000000"', '"endLsn":"0/03000000"'));
            const foreign = walRecord({
                fileName: "000000010000000000000004",
                endLsn: "0/04000000",
                policyId: "policy-2",
            });

            const removed = await backupStorageService.removeWal(policy, "recovery-key", [
                { generation: 1, timelineId: "1", lsn: "0/5000000" },
            ]);

            expect(removed).toBe(0);
            expect(mocks.deleted).toEqual([]);
            expect(mocks.objects.has(`${foreign}.wal.json`)).toBe(true);
        });

        it("deletes nothing without a kept Backup to keep WAL from", async () => {
            walRecord({ fileName: "000000010000000000000003", endLsn: "0/04000000" });

            await expect(backupStorageService.removeWal(policy, "recovery-key", [])).resolves.toBe(0);
            expect(mocks.deleted).toEqual([]);
        });
    });

    describe("the end of an archive", () => {
        it("is when the stream received the newest signed WAL file of the generation", async () => {
            streamedWal("000000020000000000000007", "2026-12-07T14:01:00Z");
            streamedWal("000000020000000000000008", "2026-12-07T14:03:30Z");
            streamedWal("000000020000000000000008.partial", "2026-12-07T14:04:10Z");
            streamedWal("00000002.history", "2026-12-07T14:09:00Z");
            streamedWal("000000010000000000000009", "2026-12-07T14:09:00Z", 1);

            await expect(backupStorageService.archiveEnd(policy, "recovery-key", 2)).resolves.toEqual(
                new Date("2026-12-07T14:04:10Z"),
            );
        });

        it("skips a record whose signature does not hold, and is unknown without WAL", async () => {
            streamedWal("000000020000000000000007", "2026-12-07T14:01:00Z");
            streamedWal("000000020000000000000008", "2026-12-07T14:09:00Z", 2, "another-key");

            await expect(backupStorageService.archiveEnd(policy, "recovery-key", 2)).resolves.toEqual(
                new Date("2026-12-07T14:01:00Z"),
            );
            await expect(backupStorageService.archiveEnd(policy, "recovery-key", 3)).resolves.toBeUndefined();
        });
    });
});

describe("walRecordSigned", () => {
    it("holds for the record the Go runner signed (backup-runner testdata/wal-record.golden)", () => {
        const body = readFileSync("backup-runner/internal/physicalpostgres/testdata/wal-record.golden", "utf8");
        const { hmacSha256 } = JSON.parse(body) as { hmacSha256: string };

        expect(walRecordSigned(body, hmacSha256, "recovery-key")).toBe(true);
        expect(walRecordSigned(body, hmacSha256, "another-key")).toBe(false);
        expect(walRecordSigned(body.replace('"policy-a"', '"policy-b"'), hmacSha256, "recovery-key")).toBe(false);
    });
});

describe("walReceivedAt", () => {
    const body = readFileSync("backup-runner/internal/physicalpostgres/testdata/wal-record.golden", "utf8");
    const golden = { id: "policy-a", organizationId: "org-a", storageConnectionId: "storage-1" };
    const key = "organizations/org-a/backup-policies/policy-a/runs/wal/1/000000010000000000000003.wal.json";

    it("reads when the stream received the file the Go runner recorded", () => {
        expect(walReceivedAt(golden, 1, key, body, "recovery-key")).toEqual(new Date("2026-07-18T12:00:00Z"));
    });

    it("refuses another schedule's, generation's or key's record, or a forged one", () => {
        expect(walReceivedAt({ ...golden, id: "policy-b" }, 1, key, body, "recovery-key")).toBeUndefined();
        expect(walReceivedAt(golden, 2, key, body, "recovery-key")).toBeUndefined();
        expect(walReceivedAt(golden, 1, key.replace("/1/", "/2/"), body, "recovery-key")).toBeUndefined();
        expect(walReceivedAt(golden, 1, key, body, "another-key")).toBeUndefined();
    });
});

describe("lsnValue", () => {
    it("orders LSNs across their high and low halves, and refuses anything else", () => {
        expect(lsnValue("0/16B3748")).toBe(BigInt(0x16b3748));
        expect(lsnValue("1/0")).toBe(BigInt(1) << BigInt(32));
        expect(Number(lsnValue("1/0")) > Number(lsnValue("0/FFFFFFFF"))).toBe(true);
        for (const invalid of ["", "0", "0/", "/1", "0/1/2", "G/1", "123456789/0"])
            expect(lsnValue(invalid)).toBeUndefined();
    });
});

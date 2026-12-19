import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";

const mocks = vi.hoisted(() => ({
    modified: new Map<string, Date>(),
    findConnection: vi.fn(),
    findApp: vi.fn(),
    getCredentials: vi.fn(),
    mint: vi.fn(),
    objects: new Map<string, string>(),
    /** How far the storage's clock is ahead, in its answers and its objects' times. */
    storageAheadMs: 0,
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
    if (command instanceof GetObjectCommand) return answered(command, getObject(command.input.Key ?? ""));
    if (command instanceof ListObjectsV2Command) {
        const { Prefix = "", StartAfter = "" } = command.input;
        const keys = [...mocks.objects.keys()].filter((key) => key.startsWith(Prefix) && key > StartAfter).sort();
        const Contents = keys.map((Key) => ({ Key, LastModified: mocks.modified.get(Key) }));
        return { Contents, IsTruncated: false };
    }
    if (command instanceof DeleteObjectsCommand) return deleteObjects(command.input.Delete?.Objects ?? []);
    throw new Error("unexpected command");
}

/** The output as the client answers it: through the command's own middleware, which sees the response's headers. */
async function answered(command: GetObjectCommand, output: ReturnType<typeof getObject>) {
    const date = new Date(Date.now() + mocks.storageAheadMs).toUTCString();
    const send = command.middlewareStack.resolve(
        (async () => ({ response: { headers: { date } }, output })) as never,
        {} as never,
    );
    return (await send({ input: command.input })).output;
}

function getObject(key: string) {
    const body = mocks.objects.get(key);
    if (body === undefined) throw Object.assign(new Error("not found"), { name: "NoSuchKey" });
    return { Body: { transformToString: async () => body }, LastModified: mocks.modified.get(key) };
}

function deleteObjects(objects: { Key?: string }[]) {
    for (const { Key } of objects) {
        if (!Key) continue;
        mocks.deleted.push(Key);
        mocks.objects.delete(Key);
    }
    return {};
}

import { archiveLagged } from "../runtime/volume-relocation.utils";
import backupStorageService, { ownConfirmation, ownWalRecord, walRecordSigned } from "./backup-storage.service";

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

type StreamedWal = {
    name: string;
    receivedAt: string;
    dataUntil?: string;
    parentTimeline?: number;
    switchLsn?: string;
    reachedLsn?: string;
};

const signed = (unsigned: string, recoveryKey = "recovery-key") =>
    unsigned.replace(
        '"hmacSha256":""',
        `"hmacSha256":"${createHmac("sha256", recoveryKey).update(unsigned).digest("hex")}"`,
    );

/**
 * The stream's word that its archive holds the database's WAL up to the LSN, everything it wrote until `at` by its
 * Server's clock, which the storage received at `storedAt`, at most `storedWithinMs` later.
 */
function confirmed(
    lsn: string,
    at: string,
    { storedAt = at, storedWithinMs = 0, timelineId = 1, recoveryKey = "recovery-key" } = {},
) {
    const key = `${runPrefix}/wal/2/confirmed.json`;
    const unsigned = JSON.stringify({
        version: 2,
        organizationId: "organization-1",
        policyId: "policy-1",
        generation: 2,
        timelineId,
        lsn,
        confirmedAt: at,
        storedWithinMs,
        hmacSha256: "",
    });
    mocks.objects.set(key, signed(unsigned, recoveryKey));
    mocks.modified.set(key, new Date(storedAt));
}

/** A WAL file as the stream stores it: its data, its parts list and its signed record. */
function streamedWal(file: StreamedWal, { generation = 2, recoveryKey = "recovery-key" } = {}) {
    const objectKey = `${runPrefix}/wal/${generation}/${file.name}`;
    const unsigned = JSON.stringify({
        version: 2,
        organizationId: "organization-1",
        policyId: "policy-1",
        generation,
        objectKey,
        fileName: file.name,
        timelineId: Number.parseInt(file.name.slice(0, 8), 16),
        parentTimelineId: file.parentTimeline,
        switchLsn: file.switchLsn,
        receivedAt: file.receivedAt,
        dataUntil: file.dataUntil,
        reachedLsn: file.reachedLsn,
        hmacSha256: "",
    });
    const record = signed(unsigned, recoveryKey);
    for (const [suffix, body] of [
        [".part000001", "wal"],
        [".parts", "{}"],
        [".wal.json", record],
    ] as const) {
        mocks.objects.set(`${objectKey}${suffix}`, body);
        mocks.modified.set(`${objectKey}${suffix}`, new Date(file.receivedAt));
    }
    return objectKey;
}

describe("BackupStorageService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.objects.clear();
        mocks.modified.clear();
        mocks.deleted.length = 0;
        mocks.storageAheadMs = 0;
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

    it("says whether the storage still holds all the data of a chain of Backups", async () => {
        const chain = ["run-1", "run-2"].map((run) =>
            storeBackup(run, [{ key: `${runPrefix}/${run}/artifact.data.part-0`, size: 10 }], 10),
        );
        const keys = chain.map(({ objectKey }) => objectKey);
        await expect(backupStorageService.holds(policy, keys)).resolves.toBe(true);

        mocks.objects.delete(`${keys[0]}.part-0`);
        await expect(backupStorageService.holds(policy, keys)).resolves.toBe(false);
        mocks.objects.set(`${keys[0]}.part-0`, "part");
        mocks.objects.delete(`${keys[1]}.parts`);
        await expect(backupStorageService.holds(policy, keys)).resolves.toBe(false);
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

    it("deletes every Backup and WAL file of a schedule, and nothing of another schedule", async () => {
        storeBackup("run-1", [{ key: `${runPrefix}/run-1/artifact.data.part-0`, size: 10 }], 10);
        mocks.objects.set(`${runPrefix}/wal/1/000000010000000000000001.part000001`, "wal");
        const other = "organizations/organization-1/backup-policies/policy-10/runs/run-2/metadata.json";
        mocks.objects.set(other, "{}");

        await backupStorageService.removePolicy(policy);

        expect([...mocks.objects.keys()]).toEqual([other]);
        expect(mocks.deleted).toContain(`${runPrefix}/wal/1/000000010000000000000001.part000001`);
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

    it("sizes the WAL a restore to the latest data replays, from its Backup's end in its generation on", async () => {
        for (const name of ["000000020000000000000006", "000000020000000000000007", "000000020000000000000008.partial"])
            streamedWal({ name, receivedAt: "2026-12-07T14:01:00Z" });
        streamedWal({ name: "000000010000000000000009", receivedAt: "2026-12-07T14:09:00Z" }, { generation: 1 });

        await expect(
            backupStorageService.walBytesAfter(policy, { walGeneration: 2, walEnd: "0/7000028" }),
        ).resolves.toBe(2 * 16 * 1024 ** 2);
        await expect(backupStorageService.walBytesAfter(policy, { walGeneration: null, walEnd: null })).resolves.toBe(
            0,
        );
    });

    describe("the end of an archive", () => {
        const tip = { timelineId: "1", walEnd: "0/03000120" };
        const segment = (number: number) => `0000000100000000${number.toString(16).toUpperCase().padStart(8, "0")}`;
        const at = (minute: number) => `2026-12-07T14:${String(minute).padStart(2, "0")}:00Z`;
        /** Each holds commits until the minute of its number, and arrived half a minute later. */
        const streamed = (...numbers: number[]) =>
            numbers.map((number) =>
                streamedWal({
                    name: segment(number),
                    receivedAt: at(number).replace(":00Z", ":30Z"),
                    dataUntil: at(number),
                }),
            );
        beforeEach(() => {
            vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-07T15:00:00Z") });
        });
        afterEach(() => {
            vi.useRealTimers();
        });
        const archiveEnd = (generation = 2) => backupStorageService.archiveEnd(policy, "recovery-key", generation, tip);

        it("is the last commit before the first missing segment, however new the WAL after it is", async () => {
            streamed(3, 4, 5);
            streamedWal({ name: `${segment(53)}.partial`, receivedAt: at(59), dataUntil: at(58) });

            await expect(archiveEnd()).resolves.toMatchObject({
                at: new Date(at(5)),
                missing: { segment: segment(6), since: new Date(at(59)) },
            });
        });

        it("is the newest commit of an archive without a hole, the segment in progress included", async () => {
            streamed(2, 3, 4, 5);
            streamedWal({ name: `${segment(6)}.partial`, receivedAt: at(10), dataUntil: at(9) });
            streamedWal({ name: segment(7), receivedAt: at(20), dataUntil: at(19) }, { generation: 1 });

            await expect(archiveEnd()).resolves.toMatchObject({ at: new Date(at(9)), missing: undefined });
        });

        it("is not known when no WAL after the Backup is archived", async () => {
            streamed(2, 3);

            await expect(archiveEnd()).resolves.toMatchObject({ at: undefined, missing: undefined });
            await expect(archiveEnd(3)).resolves.toMatchObject({ at: undefined, missing: undefined });
        });

        it.each([".part000001", ".parts", ".wal.json"])("ends before a segment whose %s is gone", async (suffix) => {
            const [, lost] = streamed(4, 5, 6);
            mocks.objects.delete(`${lost}${suffix}`);

            await expect(archiveEnd()).resolves.toMatchObject({
                at: new Date(at(4)),
                missing: { segment: segment(5), since: new Date(at(6).replace(":00Z", ":30Z")) },
            });
        });

        it("ends before a record whose signature does not hold", async () => {
            streamed(4);
            streamedWal({ name: segment(5), receivedAt: at(6), dataUntil: at(5) }, { recoveryKey: "another-key" });

            await expect(archiveEnd()).resolves.toMatchObject({
                at: new Date(at(4)),
                missing: { segment: segment(5), since: new Date(at(6)) },
            });
        });

        it("is the last commit of an earlier file when the newest ones hold none", async () => {
            streamed(4);
            for (const number of [5, 6]) streamedWal({ name: segment(number), receivedAt: at(number) });

            await expect(archiveEnd()).resolves.toMatchObject({ at: new Date(at(4)), missing: undefined });
        });

        it("holds everything until its stream confirmed it, however old an idle database's last commit is", async () => {
            streamed(4);
            streamedWal({
                name: `${segment(5)}.partial`,
                receivedAt: at(6),
                dataUntil: at(5),
                reachedLsn: "0/05000200",
            });
            confirmed("0/05000200", at(59));

            await expect(archiveEnd()).resolves.toEqual({
                at: new Date(at(5)),
                confirmedAt: new Date(at(59)),
                confirmedServerTime: new Date(at(59)),
                missing: undefined,
            });
        });

        it("holds everything until the confirmation of a database that wrote nothing since its Backup", async () => {
            confirmed("0/04000000", at(59));

            await expect(archiveEnd()).resolves.toEqual({
                at: undefined,
                confirmedAt: new Date(at(59)),
                confirmedServerTime: new Date(at(59)),
                missing: undefined,
            });
        });

        /** The minute asked, when stored by the storage's clock, and the minutes behind and ahead. Lost at 14:50. */
        describe.each([
            ["a stalled stream, its Server's clock ahead", 35, at(35), 0, 20, 0, at(35), true],
            ["a stream 15 minutes behind, its Server's clock ahead", 35, at(50), 15, 20, 0, at(35), true],
            ["a stream that keeps up, its Server's clock behind", 49, at(49), 0, -20, 0, at(49), false],
            ["a stalled stream, its storage's clock ahead", 35, at(55), 0, 0, 20, at(35), true],
            ["a stream that keeps up, its storage's clock behind", 49, at(29), 0, 0, -20, at(49), false],
            ["an object from its storage's future", 35, "2026-12-07T16:00:00Z", 0, 0, 0, undefined, true],
        ])("by %s", (_, asked, storedAt, behind, serverAhead, storageAhead, until, lagged) => {
            it(lagged ? "does not let its database move" : "lets its database move", async () => {
                const serverTime = new Date(Date.parse(at(asked)) + serverAhead * 60_000);
                mocks.storageAheadMs = storageAhead * 60_000;
                confirmed("0/04000000", serverTime.toISOString(), { storedAt, storedWithinMs: behind * 60_000 });

                const { confirmedAt, confirmedServerTime } = await archiveEnd();
                const archive = { confirmedAt: confirmedAt ?? null, lastCommitAt: null };
                expect(archiveLagged(new Date(at(50)), archive)).toBe(lagged);
                expect(confirmedAt).toEqual(until && new Date(until));
                // Recovery targets and commits go by the Server's clock.
                expect(confirmedServerTime).toEqual(serverTime);
            });
        });

        it.each([
            ["WAL its usable files lack", () => confirmed("0/07000100", at(59))],
            ["more than its segment in progress holds", () => confirmed("0/06000300", at(59))],
            ["WAL behind a missing segment", () => streamed(8).map(() => confirmed("0/08000100", at(59)))],
            ["another timeline's WAL", () => confirmed("0/06000100", at(59), { timelineId: 2 })],
            ["with another key", () => confirmed("0/06000100", at(59), { recoveryKey: "another-key" })],
        ])("is not confirmed by a confirmation of %s", async (_, confirm) => {
            streamed(4, 5);
            streamedWal({
                name: `${segment(6)}.partial`,
                receivedAt: at(7),
                dataUntil: at(6),
                reachedLsn: "0/06000200",
            });
            confirm();

            await expect(archiveEnd()).resolves.toMatchObject({ at: new Date(at(6)), confirmedAt: undefined });
        });

        it("is not confirmed by a segment whose record is not its stream's", async () => {
            streamed(4);
            streamedWal({ name: segment(5), receivedAt: at(6), dataUntil: at(5) }, { recoveryKey: "another-key" });
            confirmed("0/05000100", at(59));

            await expect(archiveEnd()).resolves.toMatchObject({ confirmedAt: undefined });
        });

        it("follows a timeline's history to the WAL after its switch", async () => {
            streamed(4);
            streamedWal({ name: "00000002.history", receivedAt: at(5), parentTimeline: 1, switchLsn: "0/05800000" });
            streamedWal({ name: "000000020000000000000005", receivedAt: at(6), dataUntil: at(5) });

            await expect(archiveEnd()).resolves.toMatchObject({ at: new Date(at(5)), missing: undefined });
        });
    });
});

describe("ownConfirmation", () => {
    const body = readFileSync("backup-runner/internal/physicalpostgres/testdata/wal-confirmation.golden", "utf8");
    const golden = { id: "policy-a", organizationId: "org-a", storageConnectionId: "storage-1" };

    it("reads the confirmation the Go runner signed (backup-runner testdata/wal-confirmation.golden)", () => {
        const now = new Date("2026-07-18T12:00:00Z");
        expect(ownConfirmation(golden, 1, { body, ageMs: 40_000 }, "recovery-key", now)).toEqual({
            position: { timelineId: 1, lsn: "0/04000200" },
            at: new Date("2026-07-18T11:59:00Z"),
            serverTime: new Date("2026-07-18T12:00:00.250Z"),
        });
    });

    it("is not counted from now while its storage doesn't say when it received it", () => {
        expect(ownConfirmation(golden, 1, { body }, "recovery-key")).toMatchObject({ at: undefined });
    });

    it("refuses another schedule's, generation's or key's, and one that is none", () => {
        expect(ownConfirmation({ ...golden, id: "policy-b" }, 1, { body }, "recovery-key")).toBeUndefined();
        expect(ownConfirmation(golden, 2, { body }, "recovery-key")).toBeUndefined();
        expect(ownConfirmation(golden, 1, { body }, "another-key")).toBeUndefined();
        expect(ownConfirmation(golden, 1, { body: "<html>" }, "recovery-key")).toBeUndefined();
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

describe("ownWalRecord", () => {
    const body = readFileSync("backup-runner/internal/physicalpostgres/testdata/wal-record.golden", "utf8");
    const golden = { id: "policy-a", organizationId: "org-a", storageConnectionId: "storage-1" };
    const key = "organizations/org-a/backup-policies/policy-a/runs/wal/1/000000010000000000000003.wal.json";

    it("reads until when the file the Go runner recorded holds every commit", () => {
        expect(ownWalRecord(golden, 1, key, body, "recovery-key")?.dataUntil).toBe("2026-07-18T11:59:58.5Z");
    });

    it("refuses another schedule's, generation's or key's record, a forged one and one that is none", () => {
        expect(ownWalRecord({ ...golden, id: "policy-b" }, 1, key, body, "recovery-key")).toBeUndefined();
        expect(ownWalRecord(golden, 2, key, body, "recovery-key")).toBeUndefined();
        expect(ownWalRecord(golden, 1, key.replace("/1/", "/2/"), body, "recovery-key")).toBeUndefined();
        expect(ownWalRecord(golden, 1, key, body, "another-key")).toBeUndefined();
        expect(ownWalRecord(golden, 1, key, "cut sh", "recovery-key")).toBeUndefined();
    });
});

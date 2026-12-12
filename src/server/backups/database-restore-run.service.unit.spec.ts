const mocks = vi.hoisted(() => ({
    findRestore: vi.fn(),
    updateRestore: vi.fn(),
    updateVolume: vi.fn(),
    createEvent: vi.fn(),
    startOwn: vi.fn(),
    cancelTask: vi.fn(),
    dataVolume: vi.fn(),
    shortage: vi.fn(),
    waitForDeletions: vi.fn(),
    signal: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: (steps: Promise<unknown>[]) => Promise.all(steps),
            restoreRun: { findFirst: mocks.findRestore, updateMany: mocks.updateRestore },
            appVolume: { update: mocks.updateVolume },
            appEvent: { create: mocks.createEvent },
        },
    },
}));
vi.mock("../runtime/task.service", () => ({ default: { startOwn: mocks.startOwn, cancel: mocks.cancelTask } }));
vi.mock("../runtime/volume.service", () => ({
    default: {
        dataVolumeOf: mocks.dataVolume,
        restoreShortage: mocks.shortage,
        waitForDeletions: mocks.waitForDeletions,
    },
}));
vi.mock("../compute/node-work-signal.utils", () => ({ signalNodeWork: mocks.signal }));
vi.mock("../apps/app.service", () => ({
    default: {
        getExtendedForExecution: vi.fn().mockResolvedValue({
            id: "app-1",
            appType: "POSTGRES",
            containerImageSource: "postgres:18",
            environmentId: "environment-1",
            environment: { computeId: "compute-1" },
            project: { organizationId: "organization-1" },
        }),
    },
}));
vi.mock("../apps/app-template.utils", () => ({
    AppTemplateUtils: {
        getDatabaseModelFromApp: () => ({
            hostname: "database",
            port: 5432,
            databaseName: "app",
            username: "app",
            password: "database-secret",
        }),
    },
}));
vi.mock("../apps/postgres-extension.service", () => ({ default: { mountForRestore: vi.fn() } }));
vi.mock("../utils/crypto.utils", () => ({ CryptoUtils: { decrypt: () => "recovery-key" } }));
vi.mock("./backup-storage.service", () => ({
    default: {
        runCredentials: vi.fn().mockResolvedValue({
            endpoint: "https://storage.example.com",
            region: "auto",
            bucket: "backups",
            accessKey: "access",
            secretKey: "storage-secret",
            usePathStyle: false,
            skipTlsVerify: false,
        }),
    },
}));
vi.mock("./backup-live.utils", () => ({ restoreRunChanged: vi.fn() }));
vi.mock("./restore-execution.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./restore-execution.utils")>()),
    withRestoreLock: (_id: string, run: () => unknown) => run(),
}));

import databaseRestoreRunService from "./database-restore-run.service";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const LAST = 8;
const artifact = (id: string, sizes: object) => ({
    id,
    objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
    postgresExtensions: [],
    run: { policy: { id: "policy-1", databaseEngine: "POSTGRESQL", encryptedRecoveryKey: "encrypted" } },
    ...sizes,
});
const backup = artifact("f7fb0012-702b-4239-888c-3dc2dd25f36e", {
    fileBytes: BigInt(3 * GIB),
    rawSizeBytes: BigInt(GIB),
    sizeBytes: BigInt(GIB - 1),
});
const saved = artifact("a7fb0012-702b-4239-888c-3dc2dd25f36e", {
    fileBytes: null,
    rawSizeBytes: null,
    sizeBytes: BigInt(500),
});
const volume = { id: "volume-1", handle: "h1", serverId: "server-1", imageBytes: 4 * GIB };
const running = {
    id: "restore-1",
    organizationId: "organization-1",
    targetAppId: "app-1",
    status: "RUNNING",
    taskId: "task-1" as string | null,
    attempt: 1,
    puttingBack: false,
    errorCode: null as string | null,
    imageSize: null as number | null,
    updatedAt: new Date(),
    artifactId: backup.id,
    preRestoreArtifactId: saved.id,
    artifact: backup,
    preRestoreArtifact: saved,
    targetVolume: null as object | null,
};
const puttingBack = { ...running, puttingBack: true, errorCode: "DISK_FULL", attempt: 3 };

const task = (failure: object) =>
    ({
        id: "task-1",
        state: "FAILED",
        output: JSON.stringify({ version: 1, status: "FAILED", ...failure }),
        startedAt: new Date(),
        exitCode: 1,
        lost: false,
    }) as never;
/** Its Server restarted while it ran, and never told that it had started. */
const lost = {
    id: "task-1",
    state: "FAILED",
    output: null,
    startedAt: null,
    exitCode: null,
    lost: true,
    error: "The Server restarted.",
} as never;
const completed = (artifactId: string) =>
    ({
        id: "task-1",
        state: "SUCCEEDED",
        output: JSON.stringify({
            version: 1,
            action: "RESTORE",
            status: "COMPLETED",
            runId: "restore-1",
            artifactId,
            durationMs: 5,
            completedAt: "2026-12-11T00:00:00Z",
        }),
    }) as never;
const change = () => mocks.updateRestore.mock.calls[0]?.[0].data;

describe("DatabaseRestoreRunService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `runner@sha256:${"a".repeat(64)}`);
        mocks.findRestore.mockReset();
        mocks.updateRestore.mockResolvedValue({ count: 1 });
        mocks.dataVolume.mockResolvedValue(volume);
        mocks.shortage.mockResolvedValue(null);
        mocks.startOwn.mockResolvedValue({ id: "task-2" });
    });
    afterEach(() => void vi.unstubAllEnvs());

    describe("a runner that found too little room", () => {
        it("makes the Volume larger by what is missing, and says so", async () => {
            mocks.findRestore.mockResolvedValue(running);

            await databaseRestoreRunService.recordEnd(
                "restore-1",
                task({ errorCode: "VOLUME_TOO_SMALL", shortBytes: 100 * MIB }),
            );

            expect(mocks.shortage).toHaveBeenCalledWith(expect.anything(), "server-1", {
                imageBytes: 128 * MIB,
                writtenBytes: 128 * MIB,
                reserve: 0.1,
            });
            expect(change()).toEqual({
                taskId: null,
                attempt: 2,
                imageSize: 4 * 1024 + 128,
                targetVolumeId: "volume-1",
                errorMessage: "Fastploy is making the database's Volume larger: the restore needs the room.",
            });
            expect(mocks.signal).toHaveBeenCalledWith("server-1");
        });

        it("ends with the sizes, changing nothing, when the Server has no room either", async () => {
            mocks.findRestore.mockResolvedValue(running);
            mocks.shortage.mockResolvedValue({ server: "compute-a", roomBytes: 0 });

            await databaseRestoreRunService.recordEnd(
                "restore-1",
                task({ errorCode: "VOLUME_TOO_SMALL", shortBytes: GIB }),
            );

            expect(change()).toMatchObject({
                status: "FAILED",
                errorCode: "VOLUME_TOO_SMALL",
                errorMessage:
                    "This restore needs 5.13 GB in the database's Volume, which holds 4 GB, and compute-a has 0 B of Volume space to spare, with a tenth kept free. Delete Volumes or restore points on that Server, then restore again. Nothing was changed.",
            });
            expect(change()).not.toHaveProperty("databaseEmptied");
        });

        it("stops growing a Volume that is never large enough", async () => {
            mocks.findRestore.mockResolvedValue({ ...running, attempt: LAST - 1 });

            await databaseRestoreRunService.recordEnd(
                "restore-1",
                task({ errorCode: "VOLUME_TOO_SMALL", shortBytes: MIB }),
            );

            expect(change()).toMatchObject({ status: "FAILED", errorCode: "VOLUME_TOO_SMALL" });
        });
    });

    describe("a Server that restarted while it ran", () => {
        it("puts the saved copy back, because the restore may have emptied the database", async () => {
            mocks.findRestore.mockResolvedValue(running);

            await databaseRestoreRunService.recordEnd("restore-1", lost);

            expect(change()).toMatchObject({
                puttingBack: true,
                taskId: null,
                errorCode: "RUNNER_INTERRUPTED",
            });
        });

        it("ends a restore into a new database, which has nothing to put back, and says what it may hold", async () => {
            mocks.findRestore.mockResolvedValue({
                ...running,
                intoNewDatabase: true,
                preRestoreArtifactId: null,
                preRestoreArtifact: null,
            });

            await databaseRestoreRunService.recordEnd("restore-1", lost);

            expect(change()).toMatchObject({
                status: "FAILED",
                errorCode: "RUNNER_INTERRUPTED",
                errorMessage:
                    "The Server restarted or lost the restore while it ran. The database the Backup came from was not changed. The new database may hold part of the Backup: restore into it again, or delete it.",
            });
            expect(change()).not.toHaveProperty("puttingBack");
        });

        it("leaves the Backup of a restore into a new database to retention when its result can't be confirmed", async () => {
            mocks.findRestore.mockResolvedValue({
                ...running,
                intoNewDatabase: true,
                preRestoreArtifactId: null,
                preRestoreArtifact: null,
            });

            await databaseRestoreRunService.recordEnd("restore-1", completed("0b8f6d2e-3c1a-4f5e-9d7b-2a6c8e4f1b3d"));

            expect(change()).toMatchObject({
                status: "FAILED",
                errorCode: "RUNNER_RESULT_MISMATCH",
                errorMessage:
                    "Fastploy couldn't confirm the restore finished. The database the Backup came from was not changed. The new database may hold part of the Backup: restore into it again, or delete it.",
            });
            expect(change()).not.toHaveProperty("databaseEmptied");
        });

        it("loads the saved copy again, up to the last attempt", async () => {
            mocks.findRestore.mockResolvedValue(puttingBack);
            await databaseRestoreRunService.recordEnd("restore-1", lost);
            expect(change()).toEqual({ taskId: null, attempt: 4 });

            mocks.updateRestore.mockClear();
            mocks.findRestore.mockResolvedValue({ ...puttingBack, attempt: LAST - 1 });
            await databaseRestoreRunService.recordEnd("restore-1", lost);
            expect(change()).toMatchObject({ status: "FAILED", errorCode: "PUT_BACK_FAILED" });
        });
    });

    describe("putting the saved copy back", () => {
        it("grows the Volume again when the copy needs it too, and keeps saying what it does", async () => {
            mocks.findRestore.mockResolvedValue(puttingBack);

            await databaseRestoreRunService.recordEnd(
                "restore-1",
                task({ errorCode: "DISK_FULL", databaseEmptied: true, shortBytes: 64 * MIB }),
            );

            expect(change()).toMatchObject({ attempt: 4, imageSize: 4 * 1024 + 128 });
            expect(change()).not.toHaveProperty("errorMessage");
        });

        it("loads the copy into the room there is when its Server has no more", async () => {
            mocks.findRestore.mockResolvedValue(puttingBack);
            mocks.shortage.mockResolvedValue({ server: "compute-a", roomBytes: 0 });

            await databaseRestoreRunService.recordEnd(
                "restore-1",
                task({ errorCode: "VOLUME_TOO_SMALL", shortBytes: MIB }),
            );
            expect(change()).toEqual({ taskId: null, attempt: LAST, imageSize: null });

            mocks.findRestore.mockResolvedValue({ ...puttingBack, taskId: null, attempt: LAST });
            await databaseRestoreRunService.proceed("restore-1");
            const [{ main, source, placement }] = mocks.startOwn.mock.calls[0];
            expect({ source, placement }).toEqual({
                source: `restore-restore-1-${LAST}`,
                placement: { serverId: "server-1" },
            });
            expect(JSON.parse(Buffer.from(main.bundle.files[0].content, "base64").toString())).toMatchObject({
                artifactId: saved.id,
                volume: { path: "/fastploy/volume" },
                dump: { dataBytes: 0, dumpBytes: 500, anyRoom: true },
            });
        });

        it("leaves Undo restore, and says what it needs, when the copy does not fit either", async () => {
            mocks.findRestore.mockResolvedValue({ ...puttingBack, attempt: LAST });

            await databaseRestoreRunService.recordEnd(
                "restore-1",
                task({ errorCode: "DISK_FULL", databaseEmptied: true, shortBytes: MIB }),
            );

            expect(change()).toMatchObject({
                status: "FAILED",
                errorCode: "PUT_BACK_FAILED",
                errorMessage:
                    "The database ran out of disk space during the restore. Fastploy couldn't put back the data saved before the restore, so the database is empty or incomplete. Its Volume is full and its Server has no room to make it larger. Delete Volumes or restore points on that Server, then undo the restore to bring back the saved copy.",
            });
            expect(change()).not.toHaveProperty("databaseEmptied");
        });

        it.each([
            [
                "DISK_FULL",
                "FAILED",
                "The database ran out of disk space during the restore. Fastploy put back the data saved before the restore. Make its Volume larger, then restore again.",
            ],
            [
                "CANCELLED_BY_USER",
                "CANCELLED",
                "The restore was stopped. Fastploy put back the data saved before the restore.",
            ],
        ])(
            "ends a restore that failed with %s as %s once the copy is back",
            async (errorCode, status, errorMessage) => {
                mocks.findRestore.mockResolvedValue({ ...puttingBack, errorCode });

                await databaseRestoreRunService.recordEnd("restore-1", completed(saved.id));

                expect(change()).toMatchObject({ status, errorMessage, databaseEmptied: false, activeTargetKey: null });
            },
        );

        it("completes an Undo restore, and leaves nothing of that database to undo", async () => {
            mocks.findRestore.mockResolvedValue({ ...puttingBack, artifactId: saved.id, errorCode: null });

            await databaseRestoreRunService.recordEnd("restore-1", completed(saved.id));

            expect(change()).toMatchObject({ status: "COMPLETED", errorCode: null, errorMessage: null });
            expect(mocks.updateRestore).toHaveBeenLastCalledWith({
                where: { targetAppId: "app-1", databaseEmptied: true },
                data: { databaseEmptied: false },
            });
        });
    });

    it("sends the runner the room's numbers: the Backup's data, its dump and the saved copy's", async () => {
        mocks.findRestore.mockResolvedValue({ ...running, taskId: null });

        await databaseRestoreRunService.proceed("restore-1");

        const [{ main, source }] = mocks.startOwn.mock.calls[0];
        expect(source).toBe("restore-restore-1");
        expect(JSON.parse(Buffer.from(main.bundle.files[0].content, "base64").toString()).dump).toEqual({
            dataBytes: 3 * GIB,
            dumpBytes: GIB,
            savedDumpBytes: 500,
        });
        expect(main.spec.volumes).toEqual([{ volume: "h1", path: "/fastploy/volume", readOnly: true, snapshot: null }]);
    });

    it("starts the saved copy for a day, and any other restore for an hour, before it gives up", async () => {
        const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60_000);
        mocks.startOwn.mockRejectedValue(new Error("no Agent"));

        mocks.findRestore.mockResolvedValue({ ...puttingBack, taskId: null, updatedAt: hoursAgo(2) });
        await expect(databaseRestoreRunService.proceed("restore-1")).rejects.toThrow("no Agent");
        expect(mocks.updateRestore).not.toHaveBeenCalled();

        mocks.findRestore.mockResolvedValue({ ...running, taskId: null, updatedAt: hoursAgo(2) });
        await databaseRestoreRunService.proceed("restore-1");
        expect(change()).toMatchObject({
            status: "FAILED",
            errorCode: "SCHEDULE_FAILED",
            errorMessage: "The restore failed on your Compute. Nothing was changed.",
        });
    });

    describe("the Volume that grows", () => {
        const growing = {
            ...running,
            taskId: null,
            attempt: 2,
            imageSize: 5 * 1024,
            targetVolume: {
                id: "volume-1",
                handle: "h1",
                appId: "app-1",
                size: 4 * 1024,
                imageSize: 4 * 1024,
                containerMountPath: "/data",
            },
        };
        const answer = (outcome: { state: string; error: string | null }) =>
            databaseRestoreRunService.recordGrowth("server-1", { volume: "h1", sizeBytes: 5 * GIB }, outcome);

        it("keeps its restore waiting until it has grown, for an hour", async () => {
            mocks.findRestore.mockResolvedValue(growing);
            await databaseRestoreRunService.proceed("restore-1");
            expect(mocks.startOwn).not.toHaveBeenCalled();
            expect(mocks.updateRestore).not.toHaveBeenCalled();

            mocks.findRestore.mockResolvedValue({ ...growing, updatedAt: new Date(Date.now() - 2 * 60 * 60_000) });
            await databaseRestoreRunService.proceed("restore-1");
            expect(change()).toMatchObject({
                status: "FAILED",
                errorMessage:
                    "Its Server didn't make the database's Volume larger within an hour. Nothing was changed.",
            });
        });

        it("records the size the App sees, then lets the restore go on", async () => {
            mocks.findRestore.mockResolvedValueOnce(growing).mockResolvedValueOnce({
                ...growing,
                targetVolume: { ...growing.targetVolume, imageSize: 5 * 1024 },
            });

            expect(await answer({ state: "SUCCEEDED", error: null })).toBe(true);

            expect(mocks.updateVolume).toHaveBeenCalledWith({
                where: { id: "volume-1" },
                data: { imageSize: 5 * 1024 },
            });
            expect(mocks.createEvent).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    reason: "VOLUME_ENLARGED",
                    message:
                        "The Volume at /data takes 5 GB instead of 4 GB: its restore needs the room, and a Volume never shrinks.",
                }),
            });
            expect(mocks.startOwn).toHaveBeenCalledWith(expect.objectContaining({ source: "restore-restore-1-2" }));
        });

        it("ends the restore, changing nothing, when the Server could not grow it", async () => {
            mocks.findRestore.mockResolvedValueOnce(growing).mockResolvedValue(null);
            mocks.waitForDeletions.mockResolvedValue(false);

            expect(await answer({ state: "FAILED", error: "xfs_growfs failed" })).toBe(true);

            expect(mocks.updateVolume).not.toHaveBeenCalled();
            expect(change()).toMatchObject({
                status: "FAILED",
                errorMessage: "Its Server couldn't make the database's Volume larger. Nothing was changed.",
            });
        });

        it("leaves a Volume alone that no restore grows", async () => {
            mocks.findRestore.mockResolvedValue(null);
            expect(await answer({ state: "SUCCEEDED", error: null })).toBe(false);
            expect(mocks.updateVolume).not.toHaveBeenCalled();
        });
    });
});

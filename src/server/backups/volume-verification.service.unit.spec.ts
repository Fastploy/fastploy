import { nodeWorkSignal } from "../signals/node-work.signal";

const mocks = vi.hoisted(() => ({
    findVolume: vi.fn(),
    findVerification: vi.fn(),
    findVerificationOrThrow: vi.fn(),
    findVerifications: vi.fn(),
    startVerification: vi.fn(),
    create: vi.fn(),
    fail: vi.fn(),
    startOwn: vi.fn(),
    cancelTask: vi.fn(),
    runCredentials: vi.fn(),
    decrypt: vi.fn(),
    holdsBack: vi.fn(),
    waitForDeletions: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            appVolume: { findUnique: mocks.findVolume },
            backupVerification: {
                findUnique: mocks.findVerification,
                findUniqueOrThrow: mocks.findVerificationOrThrow,
                findMany: mocks.findVerifications,
                updateMany: mocks.startVerification,
            },
        },
    },
}));
vi.mock("../runtime/task.service", () => ({ default: { startOwn: mocks.startOwn, cancel: mocks.cancelTask } }));
vi.mock("../runtime/volume.service", () => ({
    default: { holdsBack: mocks.holdsBack, waitForDeletions: mocks.waitForDeletions },
}));
vi.mock("./backup-storage.service", () => ({ default: { runCredentials: mocks.runCredentials } }));
vi.mock("./backup-verification-lifecycle.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./backup-verification-lifecycle.service")>()),
    default: { create: mocks.create, fail: mocks.fail },
}));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: mocks.decrypt } };
});

import volumeVerificationService from "./volume-verification.service";

const artifactId = "f7fb0012-702b-4239-888c-3dc2dd25f36e";
const MIB = 1024 * 1024;
const storage = {
    endpoint: "https://storage.example",
    region: "auto",
    bucket: "backups",
    accessKey: "read-key",
    secretKey: "read-secret",
    usePathStyle: false,
    skipTlsVerify: false,
};

const madeVerification = (fields: Record<string, unknown> = {}) => ({
    id: "verification-1",
    status: "PENDING",
    taskId: null,
    volumeHandle: "throwaway-1",
    serverId: "server-1",
    artifact: {
        id: artifactId,
        objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
        run: {
            organizationId: "organization-1",
            policy: {
                id: "policy-1",
                appId: "app-1",
                computeId: "compute-1",
                environmentId: "environment-1",
                storageConnectionId: "storage-1",
                encryptedRecoveryKey: "encrypted-key",
            },
        },
    },
    ...fields,
});

const startedTask = () => mocks.startOwn.mock.calls[0][0];
const runnerSpec = () => JSON.parse(Buffer.from(startedTask().main.bundle.files[0].content, "base64").toString("utf8"));

describe("Test restores of Volume Backups", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        mocks.create.mockImplementation(async (id: string, artifact: string, options: unknown, volume: unknown) => ({
            id,
            artifactId: artifact,
            options,
            ...(volume as object),
        }));
        mocks.decrypt.mockReturnValue("recovery-key");
        mocks.runCredentials.mockResolvedValue(storage);
        mocks.startOwn.mockResolvedValue({ id: "task-1" });
        mocks.startVerification.mockResolvedValue({ count: 1 });
        mocks.findVerificationOrThrow.mockResolvedValue(madeVerification());
        mocks.holdsBack.mockResolvedValue(false);
        mocks.waitForDeletions.mockResolvedValue(false);
    });
    afterEach(() => vi.unstubAllEnvs());

    describe("start", () => {
        it("records a throwaway Volume on the Volume's Server and sends that Server its work", async () => {
            mocks.findVolume.mockResolvedValue({ serverId: "server-1", state: "READY" });
            const options = { trigger: "SCHEDULED" as const, scheduleSlot: new Date("2026-12-13T04:30:00Z") };

            const verification = await volumeVerificationService.start(artifactId, "volume-1", options);

            expect(mocks.findVolume).toHaveBeenCalledWith({
                where: { id: "volume-1" },
                select: { serverId: true, state: true },
            });
            expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.any(String), artifactId, options, {
                volumeHandle: expect.any(String),
                serverId: "server-1",
            });
            const [id, , , volume] = mocks.create.mock.calls[0];
            expect(volume.volumeHandle).not.toBe(id);
            expect(verification).toMatchObject({ id, serverId: "server-1" });
            expect(nodeWorkSignal.publish).toHaveBeenCalledWith({ nodeId: "server-1" });
        });

        it.each([
            [null, null, "This Backup's Volume was deleted, so it can't be tested."],
            ["volume-1", null, "This Backup's Volume was deleted, so it can't be tested."],
            [
                "volume-1",
                { serverId: null, state: "PENDING" },
                "This Volume has not been made on a Server yet. Deploy its App first.",
            ],
            [
                "volume-1",
                { serverId: "server-1", state: "CREATING" },
                "This Volume has not been made on a Server yet. Deploy its App first.",
            ],
        ])("refuses a Backup of Volume %s found as %j", async (volumeId, volume, message) => {
            mocks.findVolume.mockResolvedValue(volume);

            await expect(volumeVerificationService.start(artifactId, volumeId, {})).rejects.toThrow(message);
            expect(mocks.create).not.toHaveBeenCalled();
        });

        it("refuses while Backups are unavailable, before recording anything", async () => {
            mocks.findVolume.mockResolvedValue({ serverId: "server-1", state: "RESIZING" });
            vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", "");

            await expect(volumeVerificationService.start(artifactId, "volume-1", {})).rejects.toThrow(
                "Backups are unavailable right now.",
            );
            expect(mocks.create).not.toHaveBeenCalled();
        });
    });

    it("asks the Server for each throwaway Volume not made yet, as large as its Volume", async () => {
        mocks.findVerifications.mockResolvedValue([
            { volumeHandle: "throwaway-1", artifact: { run: { policy: { volume: { size: 2048, imageSize: 4096 } } } } },
            { volumeHandle: "throwaway-2", artifact: { run: { policy: { volume: null } } } },
        ]);

        const work = await volumeVerificationService.workFor("server-1");

        expect(mocks.findVerifications.mock.calls[0][0].where).toEqual({
            serverId: "server-1",
            status: "PENDING",
            taskId: null,
            volumeHandle: { not: null },
        });
        expect(work[0]).toEqual({
            kind: "volume.create",
            source: "create:throwaway-1",
            payload: { volume: "throwaway-1", sizeBytes: 4096 * MIB },
        });
        expect(work[1]).toMatchObject({ source: "create:throwaway-2", payload: { volume: "throwaway-2" } });
        expect(work[1]?.payload.sizeBytes).toBeGreaterThan(0);
    });

    it("asks for none while the Server deletes the images whose room they need", async () => {
        mocks.findVerifications.mockResolvedValue([
            {
                id: "verification-1",
                errorMessage: null,
                volumeHandle: "throwaway-1",
                artifact: { run: { policy: { volume: { size: 2048, imageSize: 4096 } } } },
            },
        ]);
        mocks.holdsBack.mockResolvedValue(true);

        expect(await volumeVerificationService.workFor("server-1")).toEqual([]);
        expect(mocks.holdsBack).toHaveBeenCalledExactlyOnceWith("server-1", "the Volume its Test restore writes", [
            { wait: null, keep: expect.any(Function) },
        ]);
    });

    it("knows its throwaway Volumes from every other image", async () => {
        mocks.findVerification.mockImplementation(async ({ where }) =>
            where.volumeHandle === "throwaway-1" ? { id: "verification-1" } : null,
        );

        expect(await volumeVerificationService.isImage("throwaway-1")).toBe(true);
        expect(await volumeVerificationService.isImage("volume-handle")).toBe(false);
    });

    describe("once the throwaway Volume was made", () => {
        it("restores the Backup into it on its Server, as root, with a credential that only reads", async () => {
            mocks.findVerification.mockResolvedValue({ id: "verification-1", status: "PENDING", taskId: null });

            await volumeVerificationService.recordImage("server-1", "throwaway-1", { state: "SUCCEEDED", error: null });

            expect(startedTask()).toMatchObject({
                appId: "app-1",
                source: "verify-verification-1",
                placement: { serverId: "server-1" },
                needs: [],
                sidecars: [],
            });
            expect(startedTask().main.spec.volumes).toEqual([
                { volume: "throwaway-1", path: "/fastploy/volume", readOnly: false, snapshot: null },
            ]);
            expect(startedTask().main.spec.user).toEqual({ uid: 0, gid: 0 });
            expect(runnerSpec()).toMatchObject({
                action: "RESTORE",
                engine: "VOLUME",
                runId: "verification-1",
                artifactId,
                recoveryKey: "recovery-key",
                volume: { path: "/fastploy/volume" },
                storage,
            });
            expect(runnerSpec().database).toBeUndefined();
            expect(mocks.runCredentials).toHaveBeenCalledWith(
                expect.objectContaining({ id: "policy-1" }),
                "RESTORE",
                "verification-1",
                "app-1",
            );
            expect(mocks.startVerification).toHaveBeenCalledWith({
                where: { id: "verification-1", status: "PENDING", taskId: null },
                data: { status: "RUNNING", startedAt: expect.any(Date), taskId: "task-1", errorMessage: null },
            });
            expect(mocks.cancelTask).not.toHaveBeenCalled();
        });

        it("stops the task it started for a Test restore stopped meanwhile", async () => {
            mocks.findVerification.mockResolvedValue({ id: "verification-1", status: "PENDING", taskId: null });
            mocks.startVerification.mockResolvedValue({ count: 0 });

            await volumeVerificationService.recordImage("server-1", "throwaway-1", { state: "SUCCEEDED", error: null });

            expect(mocks.cancelTask).toHaveBeenCalledExactlyOnceWith("task-1");
        });

        it.each([
            [{ appId: null }, "This Backup is no longer available."],
            [{ encryptedRecoveryKey: "unreadable" }, "Couldn't start the test restore on your Compute. Try again."],
        ])("fails the Test restore, saying why, when its task can't start (%j)", async (policy, message) => {
            mocks.findVerification.mockResolvedValue({ id: "verification-1", status: "PENDING", taskId: null });
            const made = madeVerification();
            mocks.findVerificationOrThrow.mockResolvedValue({
                ...made,
                artifact: {
                    ...made.artifact,
                    run: { ...made.artifact.run, policy: { ...made.artifact.run.policy, ...policy } },
                },
            });
            mocks.decrypt.mockImplementation((value: string) => {
                if (value === "unreadable") throw new Error("bad key");
                return "recovery-key";
            });

            await volumeVerificationService.recordImage("server-1", "throwaway-1", { state: "SUCCEEDED", error: null });

            expect(mocks.startOwn).not.toHaveBeenCalled();
            expect(mocks.fail).toHaveBeenCalledExactlyOnceWith("verification-1", "SCHEDULE_FAILED", message);
        });
    });

    it("fails the Test restore when the Server couldn't make the throwaway Volume", async () => {
        mocks.findVerification.mockResolvedValue({ id: "verification-1", status: "PENDING", taskId: null });

        await volumeVerificationService.recordImage("server-1", "throwaway-1", { state: "FAILED", error: "no room" });

        expect(mocks.fail).toHaveBeenCalledExactlyOnceWith(
            "verification-1",
            "VOLUME_IMAGE_FAILED",
            "The Server couldn't make a Volume to test the restore in: no room.",
        );
        expect(mocks.startOwn).not.toHaveBeenCalled();
    });

    it("keeps the Test restore waiting, saying why, while its Server deletes the images whose room it needs", async () => {
        mocks.findVerification.mockResolvedValue({ id: "verification-1", status: "PENDING", taskId: null });
        mocks.waitForDeletions.mockImplementation(
            async (_server: string, _error: string, _image: string, keep: (wait: string) => Promise<unknown>) => {
                await keep("Server one is still deleting Volumes.");
                return true;
            },
        );

        await volumeVerificationService.recordImage("server-1", "throwaway-1", {
            state: "FAILED",
            error: "does not fit",
        });

        expect(mocks.waitForDeletions).toHaveBeenCalledWith(
            "server-1",
            "does not fit",
            "the Volume its Test restore writes",
            expect.any(Function),
        );
        expect(mocks.startVerification).toHaveBeenCalledExactlyOnceWith({
            where: { id: "verification-1", status: "PENDING", taskId: null },
            data: { errorMessage: "Server one is still deleting Volumes." },
        });
        expect(mocks.fail).not.toHaveBeenCalled();
    });

    it.each([
        ["an image no Test restore names", null],
        ["a Test restore that ended", { id: "verification-1", status: "CANCELLED", taskId: null }],
        ["a Test restore whose task started", { id: "verification-1", status: "RUNNING", taskId: "task-1" }],
    ])("ignores the result of %s", async (_, verification) => {
        mocks.findVerification.mockResolvedValue(verification);

        await volumeVerificationService.recordImage("server-1", "throwaway-1", { state: "SUCCEEDED", error: null });

        expect(mocks.startOwn).not.toHaveBeenCalled();
        expect(mocks.fail).not.toHaveBeenCalled();
    });
});

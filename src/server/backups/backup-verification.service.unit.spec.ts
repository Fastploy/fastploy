import { nodeWorkSignal } from "../signals/node-work.signal";

const mocks = vi.hoisted(() => ({
    findArtifact: vi.fn(),
    findWaiting: vi.fn(),
    findVerification: vi.fn(),
    findVerificationOrThrow: vi.fn(),
    findVerifications: vi.fn(),
    updateVerification: vi.fn(),
    chosen: vi.fn(),
    keyed: vi.fn(),
    state: vi.fn(),
    create: vi.fn(),
    fail: vi.fn(),
    startOwn: vi.fn(),
    cancelTask: vi.fn(),
    holdsBack: vi.fn(),
    waitForDeletions: vi.fn(),
    testRoomsOn: vi.fn(),
    plan: vi.fn(),
    containers: vi.fn(),
    copiedOrCopying: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            backupArtifact: { findFirst: mocks.findArtifact },
            backupVerification: {
                findFirst: mocks.findWaiting,
                findUnique: mocks.findVerification,
                findUniqueOrThrow: mocks.findVerificationOrThrow,
                findMany: mocks.findVerifications,
                updateMany: mocks.updateVerification,
            },
        },
    },
}));
vi.mock("../runtime/placement.service", () => ({
    default: {
        withPlacement: async (_computeId: string, work: (tx: unknown, state: unknown) => unknown) =>
            work(
                { computeNode: { findMany: mocks.keyed }, backupVerification: { updateMany: mocks.chosen } },
                mocks.state(),
            ),
    },
}));
vi.mock("../apps/postgres-image-mirror.service", () => ({ default: { copiedOrCopying: mocks.copiedOrCopying } }));
vi.mock("../runtime/task.service", () => ({ default: { startOwn: mocks.startOwn, cancel: mocks.cancelTask } }));
vi.mock("../runtime/volume.service", () => ({
    default: {
        holdsBack: mocks.holdsBack,
        waitForDeletions: mocks.waitForDeletions,
        testRoomsOn: mocks.testRoomsOn,
    },
}));
vi.mock("./backup-verification-lifecycle.service", () => ({ default: { create: mocks.create, fail: mocks.fail } }));
vi.mock("./volume-verification.service", () => ({ default: { plan: mocks.plan, containers: mocks.containers } }));
vi.mock("./database-verification.service", () => ({ default: {} }));
vi.mock("./postgres-physical-verification.service", () => ({ default: {} }));

import { ServiceException } from "@/shared/model/service.exception.model";
import backupVerificationService from "./backup-verification.service";

const GIB = 1024 ** 3;
const artifactId = "f7fb0012-702b-4239-888c-3dc2dd25f36e";

const waiting = (fields: Record<string, unknown> = {}) => ({
    id: "verification-1",
    status: "PENDING",
    trigger: "MANUAL",
    updatedAt: new Date(),
    taskId: null,
    attempt: 1,
    errorMessage: null,
    volumeHandle: "throwaway-1",
    serverId: null,
    artifact: { kind: "VOLUME", run: { policy: { appId: "app-1", computeId: "compute-1" } } },
    ...fields,
});

const server = (id: string, capabilities: string[] = []) => ({
    id,
    name: id,
    roles: ["general"],
    status: "ACTIVE",
    connected: true,
    schedulable: true,
    capabilities: ["workloads", "tasks", ...capabilities],
    cpuMillis: 1000,
    memoryBytes: GIB,
    volumeRoomBytes: 0,
});

/** The Servers and the room each has, in the order placement would try them. */
const servers = (rooms: Record<string, { room: number; testing?: number; capabilities?: string[] }>) => {
    const ids = Object.keys(rooms);
    mocks.state.mockReturnValue({ servers: ids.map((id) => server(id, rooms[id].capabilities)), replicas: [] });
    mocks.keyed.mockResolvedValue(ids.map((id) => ({ id })));
    mocks.testRoomsOn.mockImplementation(
        async (_tx: unknown, asked: string[]) =>
            new Map(
                asked.map((id) => [
                    id,
                    { id, name: id, roomBytes: rooms[id].room * GIB, testingBytes: (rooms[id].testing ?? 0) * GIB },
                ]),
            ),
    );
};

describe("BackupVerificationService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        mocks.findArtifact.mockResolvedValue({ id: artifactId });
        mocks.create.mockResolvedValue({ id: "verification-1" });
        mocks.findWaiting.mockResolvedValue(waiting());
        mocks.findVerificationOrThrow.mockResolvedValue(waiting({ serverId: "server-a" }));
        mocks.plan.mockResolvedValue({ neededBytes: 12 * GIB, needs: [], nearServerId: undefined });
        mocks.containers.mockResolvedValue({ main: "main", sidecars: [] });
        mocks.startOwn.mockResolvedValue({ id: "task-1" });
        mocks.updateVerification.mockResolvedValue({ count: 1 });
        mocks.holdsBack.mockResolvedValue(false);
        mocks.fail.mockResolvedValue(true);
        mocks.copiedOrCopying.mockResolvedValue(true);
        mocks.waitForDeletions.mockResolvedValue(false);
        servers({ "server-a": { room: 100 } });
    });
    afterEach(() => vi.unstubAllEnvs());

    describe("start", () => {
        const options = { trigger: "SCHEDULED" as const, scheduleSlot: new Date("2026-12-13T04:30:00Z") };

        it("gives the Test restore a throwaway Volume on a Server with the room, and sends that its work", async () => {
            await expect(backupVerificationService.start("organization-1", artifactId, options)).resolves.toEqual({
                id: "verification-1",
            });

            expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.any(String), artifactId, options);
            expect(mocks.chosen).toHaveBeenCalledExactlyOnceWith({
                where: { id: "verification-1", status: "PENDING", serverId: null },
                data: { serverId: "server-a", volumeBytes: BigInt(12 * GIB), errorMessage: null },
            });
            expect(nodeWorkSignal.publish).toHaveBeenCalledWith({ nodeId: "server-a" });
            expect(mocks.startOwn).not.toHaveBeenCalled();
        });

        it("prefers the Backup's own Server, and takes another when that has no room", async () => {
            mocks.plan.mockResolvedValue({ neededBytes: 12 * GIB, needs: [], nearServerId: "server-b" });
            servers({ "server-a": { room: 100 }, "server-b": { room: 50 } });
            await backupVerificationService.start("organization-1", artifactId);
            expect(mocks.chosen.mock.calls[0][0].data.serverId).toBe("server-b");

            servers({ "server-a": { room: 100 }, "server-b": { room: 5 } });
            await backupVerificationService.start("organization-1", artifactId);
            expect(mocks.chosen.mock.calls[1][0].data.serverId).toBe("server-a");
        });

        it("fails, with the sizes, when it fits on no Server, before anything runs", async () => {
            servers({ "server-a": { room: 3 }, "server-b": { room: 2 } });

            await expect(backupVerificationService.start("organization-1", artifactId)).rejects.toThrow(
                /needs 12.* of free Volume space .*server-a has 3.*server-b has 2/,
            );

            expect(mocks.fail).toHaveBeenCalledExactlyOnceWith(
                { id: "verification-1", volumeHandle: "throwaway-1" },
                "NO_ROOM_TO_TEST",
                expect.stringContaining("server-a has 3"),
            );
            expect(mocks.chosen).not.toHaveBeenCalled();
            expect(nodeWorkSignal.publish).not.toHaveBeenCalled();
        });

        it("waits, saying why, while other Test restores take the room", async () => {
            servers({ "server-a": { room: 3, testing: 20 } });

            await backupVerificationService.start("organization-1", artifactId);

            expect(mocks.fail).not.toHaveBeenCalled();
            expect(mocks.chosen).not.toHaveBeenCalled();
            expect(mocks.updateVerification).toHaveBeenCalledWith({
                where: { id: "verification-1", status: "PENDING", taskId: null },
                data: { errorMessage: "Waiting for other test restores on server-a to give their disk space back." },
            });
        });

        it("asks for a Fastploy OS update when no Server can run this kind of Test restore", async () => {
            mocks.plan.mockResolvedValue({ neededBytes: GIB, needs: ["tasks.sidecarVolumes"] });
            await expect(backupVerificationService.start("organization-1", artifactId)).rejects.toThrow(
                "Update Fastploy OS on the Compute page",
            );

            servers({ "server-a": { room: 3 }, "server-b": { room: 2, capabilities: ["tasks.sidecarVolumes"] } });
            await backupVerificationService.start("organization-1", artifactId);
            expect(mocks.chosen.mock.calls[0][0].data.serverId).toBe("server-b");
        });

        it.each([
            [
                "every Server runs an older Fastploy OS",
                { "server-a": { room: 100 } },
                /^Waiting for a Fastploy OS update/,
            ],
            [
                "only a Server without the room was updated",
                { "server-a": { room: 100 }, "server-b": { room: 0, capabilities: ["tasks.sidecarVolumes"] } },
                /^Waiting for a Fastploy OS update/,
            ],
            ["no Server is open, as during its restart", {}, /^Waiting for a Server to test this Backup on/],
        ])("leaves one nobody asked for waiting while %s", async (_why, rooms, wait) => {
            mocks.plan.mockResolvedValue({ neededBytes: GIB, needs: ["tasks.sidecarVolumes"] });
            servers(rooms);
            for (const trigger of ["SCHEDULED", "AFTER_BACKUP"]) {
                mocks.findWaiting.mockResolvedValue(waiting({ trigger, updatedAt: new Date(0) }));
                await backupVerificationService.start("organization-1", artifactId);
            }
            expect(mocks.fail).not.toHaveBeenCalled();
            expect(mocks.updateVerification).toHaveBeenCalledWith({
                where: { id: "verification-1", status: "PENDING", taskId: null },
                data: { errorMessage: expect.stringMatching(wait) },
            });
        });

        it("waits for a Server that restarts when the others lack the room, for a day at most", async () => {
            const state = {
                servers: [server("server-a"), { ...server("server-b"), connected: false, schedulable: false }],
                replicas: [],
            };
            servers({ "server-a": { room: 3 }, "server-b": { room: 100 } });
            mocks.state.mockReturnValue(state);
            const wait = expect.stringMatching(/^Waiting for a Server that is closed or not connected now/);

            mocks.findWaiting.mockResolvedValue(waiting({ trigger: "AFTER_BACKUP" }));
            await expect(backupVerificationService.place("verification-1")).resolves.toBeUndefined();
            expect(mocks.fail).not.toHaveBeenCalled();
            expect(mocks.updateVerification).toHaveBeenCalledWith({
                where: { id: "verification-1", status: "PENDING", taskId: null },
                data: { errorMessage: wait },
            });

            const said = mocks.updateVerification.mock.calls[0][0].data.errorMessage;
            mocks.findWaiting.mockResolvedValue(
                waiting({ trigger: "AFTER_BACKUP", errorMessage: said, updatedAt: new Date(0) }),
            );
            await expect(backupVerificationService.place("verification-1")).resolves.toMatch(/server-a has 3/);

            mocks.findWaiting.mockResolvedValue(waiting());
            await expect(backupVerificationService.place("verification-1")).resolves.toMatch(/server-a has 3/);
        });

        it("fails once other Test restores took the room for a day", async () => {
            servers({ "server-a": { room: 3, testing: 20 } });
            const errorMessage = "Waiting for other test restores on server-a to give their disk space back.";
            const since = (hours: number) => new Date(Date.now() - hours * 3_600_000);

            mocks.findWaiting.mockResolvedValue(waiting({ errorMessage, updatedAt: since(23) }));
            await expect(backupVerificationService.place("verification-1")).resolves.toBeUndefined();

            mocks.findWaiting.mockResolvedValue(waiting({ errorMessage, updatedAt: since(25) }));
            await expect(backupVerificationService.place("verification-1")).resolves.toContain("for a day");
            expect(mocks.fail).toHaveBeenCalledExactlyOnceWith(
                { id: "verification-1", volumeHandle: "throwaway-1" },
                "NO_ROOM_TO_TEST",
                expect.stringContaining("this Backup wasn't tested"),
            );
        });

        describe("on PostgreSQL images its Compute's registry lacks", () => {
            const images = ["ghcr.io/fastploy/postgres@sha256:base", "ghcr.io/fastploy/postgres@sha256:vector"];
            const errorMessage =
                "Waiting for the PostgreSQL images this Backup is tested with, which Fastploy is copying to this Compute.";
            beforeEach(() => {
                mocks.plan.mockResolvedValue({ neededBytes: GIB, needs: [], postgresImages: images });
                mocks.copiedOrCopying.mockResolvedValue(false);
            });

            it("waits for their copy, then runs", async () => {
                await backupVerificationService.start("organization-1", artifactId);

                expect(mocks.copiedOrCopying).toHaveBeenCalledWith("compute-1", images);
                expect(mocks.chosen).not.toHaveBeenCalled();
                expect(mocks.updateVerification).toHaveBeenCalledWith({
                    where: { id: "verification-1", status: "PENDING", taskId: null },
                    data: { errorMessage },
                });

                mocks.copiedOrCopying.mockResolvedValue(true);
                mocks.findWaiting.mockResolvedValue(waiting({ errorMessage }));
                await backupVerificationService.place("verification-1");
                expect(mocks.chosen).toHaveBeenCalledOnce();
                expect(mocks.fail).not.toHaveBeenCalled();
            });

            it("fails once they were not copied for a day", async () => {
                const since = (hours: number) => new Date(Date.now() - hours * 3_600_000);
                mocks.findWaiting.mockResolvedValue(waiting({ errorMessage, updatedAt: since(23) }));
                await expect(backupVerificationService.place("verification-1")).resolves.toBeUndefined();

                mocks.findWaiting.mockResolvedValue(waiting({ errorMessage, updatedAt: since(25) }));
                await expect(backupVerificationService.place("verification-1")).resolves.toContain("for a day");
                expect(mocks.fail).toHaveBeenCalledExactlyOnceWith(
                    { id: "verification-1", volumeHandle: "throwaway-1" },
                    "IMAGES_NOT_COPIED",
                    expect.stringContaining("this Backup wasn't tested"),
                );
            });

            it.each([
                ["is not connected", new ServiceException("The image storage is not connected.")],
                ["answers with an error", new TypeError("fetch failed")],
            ])("waits without a limit for image storage that %s, unless someone asked", async (_why, error) => {
                const wait =
                    "Waiting for this Compute's image storage, which doesn't answer. Check the Compute's Servers.";
                vi.spyOn(console, "warn").mockImplementation(() => undefined);
                vi.spyOn(console, "error").mockImplementation(() => undefined);
                mocks.copiedOrCopying.mockRejectedValue(error);
                const scheduled = waiting({ trigger: "SCHEDULED", errorMessage: wait, updatedAt: new Date(0) });
                mocks.findWaiting.mockResolvedValue(scheduled);
                await backupVerificationService.place("verification-1");
                expect(mocks.fail).not.toHaveBeenCalled();

                mocks.findWaiting.mockResolvedValue(waiting());
                await backupVerificationService.place("verification-1");
                expect(mocks.fail).toHaveBeenCalledOnce();
            });
        });

        it("answers no failure when the Test restore is tried once more", async () => {
            mocks.plan.mockRejectedValue(new ServiceException("The storage did not answer."));
            mocks.fail.mockResolvedValue(false);

            await expect(backupVerificationService.place("verification-1")).resolves.toBeUndefined();
        });

        it("says so when no Server is open", async () => {
            servers({});
            await expect(backupVerificationService.start("organization-1", artifactId)).rejects.toThrow(
                "No Server of this Compute can test a Backup now",
            );
        });

        it.each([
            [new ServiceException("Deploy the database first."), "Deploy the database first."],
            [new Error("boom"), "Couldn't start the test restore on your Compute. Try again."],
        ])("fails the Test restore, saying why, when it can't be planned (%s)", async (error, message) => {
            mocks.plan.mockRejectedValue(error);
            vi.spyOn(console, "error").mockImplementation(() => undefined);

            await expect(backupVerificationService.start("organization-1", artifactId)).rejects.toThrow(message);
            expect(mocks.fail).toHaveBeenCalledExactlyOnceWith(
                { id: "verification-1", volumeHandle: "throwaway-1" },
                "SCHEDULE_FAILED",
                message,
            );
        });

        it("fails closed for a Backup outside the Organization, or while Backups are unavailable", async () => {
            mocks.findArtifact.mockResolvedValueOnce(null);
            await expect(backupVerificationService.start("organization-2", artifactId)).rejects.toThrow(
                "This Backup is no longer available",
            );
            vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", "");
            await expect(backupVerificationService.start("organization-1", artifactId)).rejects.toThrow(
                "Backups are unavailable right now.",
            );
            expect(mocks.create).not.toHaveBeenCalled();
        });
    });

    it("asks the Server for each throwaway Volume not made yet, of the size its Backup needs", async () => {
        mocks.findVerifications.mockResolvedValue([
            { id: "verification-1", errorMessage: null, volumeHandle: "throwaway-1", volumeBytes: BigInt(4 * GIB) },
        ]);

        await expect(backupVerificationService.workFor("server-a")).resolves.toEqual([
            {
                kind: "volume.create",
                source: "create:throwaway-1",
                payload: { volume: "throwaway-1", sizeBytes: 4 * GIB },
            },
        ]);
        expect(mocks.findVerifications.mock.calls[0][0].where).toEqual({
            serverId: "server-a",
            status: "PENDING",
            taskId: null,
            volumeHandle: { not: null },
        });

        mocks.holdsBack.mockResolvedValue(true);
        await expect(backupVerificationService.workFor("server-a")).resolves.toEqual([]);
        expect(mocks.holdsBack).toHaveBeenCalledWith("server-a", "the Volume its Test restore writes", [
            { wait: null, keep: expect.any(Function) },
        ]);
    });

    it("knows its throwaway Volumes from every other image", async () => {
        mocks.findVerification.mockImplementation(async ({ where }) =>
            where.volumeHandle === "throwaway-1" ? { id: "verification-1" } : null,
        );

        expect(await backupVerificationService.isImage("throwaway-1")).toBe(true);
        expect(await backupVerificationService.isImage("volume-handle")).toBe(false);
    });

    describe("once the throwaway Volume was made", () => {
        const made = { state: "SUCCEEDED", error: null };
        beforeEach(() =>
            mocks.findVerification.mockResolvedValue({ id: "verification-1", status: "PENDING", taskId: null }),
        );

        it("runs the Test restore on its Server", async () => {
            await backupVerificationService.recordImage("server-a", "throwaway-1", made);

            expect(mocks.containers).toHaveBeenCalledWith(
                expect.objectContaining({ id: "verification-1" }),
                "throwaway-1",
            );
            expect(mocks.startOwn).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    appId: "app-1",
                    source: "verify-verification-1",
                    placement: { serverId: "server-a" },
                    main: "main",
                    sidecars: [],
                }),
            );
            expect(mocks.updateVerification).toHaveBeenCalledWith({
                where: { id: "verification-1", volumeHandle: "throwaway-1", status: "PENDING", taskId: null },
                data: { status: "RUNNING", startedAt: expect.any(Date), taskId: "task-1", errorMessage: null },
            });
            expect(mocks.cancelTask).not.toHaveBeenCalled();
        });

        it("runs its second try as a task of its own", async () => {
            mocks.findVerificationOrThrow.mockResolvedValue(waiting({ serverId: "server-a", attempt: 2 }));

            await backupVerificationService.recordImage("server-a", "throwaway-1", made);

            expect(mocks.startOwn).toHaveBeenCalledWith(expect.objectContaining({ source: "verify-verification-1-2" }));
        });

        it("stops the task it started for a Test restore stopped meanwhile", async () => {
            mocks.updateVerification.mockResolvedValue({ count: 0 });

            await backupVerificationService.recordImage("server-a", "throwaway-1", made);

            expect(mocks.cancelTask).toHaveBeenCalledExactlyOnceWith("task-1");
        });

        it.each([
            [new ServiceException("This Backup is no longer available."), "This Backup is no longer available."],
            [new Error("bad key"), "Couldn't start the test restore on your Compute. Try again."],
        ])("fails the Test restore, saying why, when its task can't start (%s)", async (error, message) => {
            mocks.containers.mockRejectedValue(error);

            await backupVerificationService.recordImage("server-a", "throwaway-1", made);

            expect(mocks.startOwn).not.toHaveBeenCalled();
            expect(mocks.fail).toHaveBeenCalledExactlyOnceWith(
                { id: "verification-1", volumeHandle: "throwaway-1" },
                "SCHEDULE_FAILED",
                message,
            );
        });

        it("fails the Test restore when the Server couldn't make the throwaway Volume", async () => {
            await backupVerificationService.recordImage("server-a", "throwaway-1", {
                state: "FAILED",
                error: "no room",
            });

            expect(mocks.fail).toHaveBeenCalledExactlyOnceWith(
                { id: "verification-1", volumeHandle: "throwaway-1" },
                "VOLUME_IMAGE_FAILED",
                "The Server couldn't make a Volume to test the restore in: no room.",
            );
            expect(mocks.startOwn).not.toHaveBeenCalled();
        });

        it("keeps it waiting, saying why, while its Server deletes the images whose room it needs", async () => {
            mocks.waitForDeletions.mockImplementation(
                async (_server: string, _error: string, _image: string, keep: (wait: string) => Promise<unknown>) => {
                    await keep("Server one is still deleting Volumes.");
                    return true;
                },
            );

            await backupVerificationService.recordImage("server-a", "throwaway-1", {
                state: "FAILED",
                error: "does not fit",
            });

            expect(mocks.updateVerification).toHaveBeenCalledExactlyOnceWith({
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

            await backupVerificationService.recordImage("server-a", "throwaway-1", made);

            expect(mocks.startOwn).not.toHaveBeenCalled();
            expect(mocks.fail).not.toHaveBeenCalled();
        });
    });
});

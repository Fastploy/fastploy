const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    findVolume: vi.fn(),
    findFileMount: vi.fn(),
    save: vi.fn(),
    remove: vi.fn(),
    removal: vi.fn(),
    saveFileMount: vi.fn(),
    removeFileMount: vi.fn(),
    usage: vi.fn(),
    shareable: vi.fn(),
    pack: vi.fn(),
    issue: vi.fn(),
    verify: vi.fn(),
    progress: vi.fn(),
    backUpNewApps: vi.fn(),
    snapshots: vi.fn(),
    take: vi.fn(),
    removeSnapshot: vi.fn(),
    restoreSnapshot: vi.fn(),
    audit: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            appVolume: { findFirst: mocks.findVolume },
            appFileMount: { findFirst: mocks.findFileMount },
        },
    },
}));
vi.mock("@/server/apps/app.service", () => ({
    default: {
        saveVolume: mocks.save,
        saveFileMount: mocks.saveFileMount,
        deleteFileMountById: mocks.removeFileMount,
        getShareableVolumesByEnvironmentId: mocks.shareable,
    },
}));
vi.mock("@/server/apps/volume-removal.service", () => ({ default: { remove: mocks.remove, plan: mocks.removal } }));
vi.mock("@/server/runtime/volume.service", () => ({ default: { usageOfApp: mocks.usage } }));
vi.mock("@/server/runtime/volume-archive.service", () => ({
    default: { prepareDownload: mocks.pack, progress: mocks.progress },
}));
vi.mock("@/server/platform/download-ticket.service", () => ({
    default: { issue: mocks.issue, verify: mocks.verify },
}));
vi.mock("@/server/backups/backup-policy.service", () => ({ default: { backUpNewApps: mocks.backUpNewApps } }));
vi.mock("@/server/runtime/volume-snapshot.service", () => ({
    default: { listForVolume: mocks.snapshots, take: mocks.take, remove: mocks.removeSnapshot },
}));
vi.mock("@/server/backups/volume-restore.service", () => ({ default: { restoreSnapshot: mocks.restoreSnapshot } }));
vi.mock("@/server/backups/restore-audit.utils", () => ({
    auditRestoreRequest: (_session: unknown, target: unknown, details: unknown, run: () => Promise<unknown>) => {
        mocks.audit(target, details);
        return run();
    },
}));

import { appRoutesUnderTest } from "./app-routes-test.utils";
import { appStorageRoutes } from "./app-storage.routes";

const call = appRoutesUnderTest(appStorageRoutes);
const volume = (patch: object = {}) => ({ containerMountPath: "/data", size: 2_048, ...patch });
const shared = (patch: object = {}) => ({
    id: "original",
    appId: "app-b",
    app: { environmentId: "production" },
    shareWithOtherApps: true,
    sharedAccess: true,
    size: 10_240,
    ...patch,
});

beforeEach(() => {
    vi.clearAllMocks();
    mocks.save.mockResolvedValue({ id: "volume-new" });
    mocks.backUpNewApps.mockResolvedValue(undefined);
    mocks.resolve.mockResolvedValue({
        rows: {
            app: { id: "app-a", projectId: "project", environmentId: "production" },
            row: { id: "volume", appId: "app-a", sharedVolumeId: null },
        },
        subject: {},
    });
});

describe("saving a Volume", () => {
    it("creates a Volume sized in MB", async () => {
        const { status } = await call("POST", "/apps/app-a/volumes", volume());
        expect(status).toBe(200);
        expect(mocks.findVolume).not.toHaveBeenCalled();
        expect(mocks.save).toHaveBeenCalledWith({
            appId: "app-a",
            containerMountPath: "/data",
            size: 2_048,
            sharedAccess: false,
            readOnly: false,
            shareWithOtherApps: false,
            id: undefined,
            sharedVolumeId: null,
        });
        expect(mocks.backUpNewApps).toHaveBeenCalledWith(expect.any(String), ["app-a"]);
    });

    it("changes only the App's own Volume", async () => {
        mocks.findVolume.mockResolvedValueOnce({ sharedVolumeId: null });
        await call("POST", "/apps/app-a/volumes", volume({ id: "volume", size: 4_096 }));
        expect(mocks.findVolume).toHaveBeenCalledWith({
            where: { id: "volume", appId: "app-a" },
            select: { sharedVolumeId: true },
        });
        expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ id: "volume", size: 4_096 }));

        mocks.findVolume.mockResolvedValueOnce(null);
        const { status } = await call("POST", "/apps/app-a/volumes", volume({ id: "another-apps" }));
        expect(status).toBe(404);
        expect(mocks.save).toHaveBeenCalledTimes(1);
    });

    it("attaches a shareable Volume of another App in the Environment with its size and type", async () => {
        mocks.findVolume.mockResolvedValue(shared());
        await call("POST", "/apps/app-a/volumes", volume({ sharedVolumeId: "original", readOnly: true }));
        expect(mocks.save).toHaveBeenCalledWith({
            appId: "app-a",
            id: undefined,
            containerMountPath: "/data",
            readOnly: true,
            size: 10_240,
            sharedAccess: true,
            shareWithOtherApps: false,
            sharedVolumeId: "original",
        });
    });

    it.each([
        [{ app: { environmentId: "staging" } }, "Attach a Volume from an App in this Environment."],
        [{ appId: "app-a" }, "Attach a Volume from another App."],
        [{ shareWithOtherApps: false }, "This Volume can't be attached."],
    ])("refuses a shared Volume with %o", async (patch, message) => {
        mocks.findVolume.mockResolvedValue(shared(patch));
        const { status, body } = await call("POST", "/apps/app-a/volumes", volume({ sharedVolumeId: "original" }));
        expect(status).toBe(400);
        expect((body as { detail: string }).detail).toContain(message);
        expect(mocks.save).not.toHaveBeenCalled();
    });

    it("keeps an attached Volume attached to its original", async () => {
        mocks.findVolume.mockResolvedValueOnce({ sharedVolumeId: "original" }).mockResolvedValueOnce(shared());
        await call("POST", "/apps/app-a/volumes", volume({ id: "volume" }));
        expect(mocks.findVolume).toHaveBeenLastCalledWith({
            where: { id: "original" },
            include: { app: { select: { environmentId: true } } },
        });
        expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ sharedVolumeId: "original" }));
    });
});

describe("a Volume's own routes", () => {
    it("says whether it deleted an own Volume or detached an attached one, with its App", async () => {
        mocks.remove.mockResolvedValueOnce(false).mockResolvedValue(true);
        expect((await call("DELETE", "/volumes/volume")).body).toEqual({
            appId: "app-a",
            detached: false,
            deleted: false,
        });
        expect(mocks.remove).toHaveBeenCalledWith("volume", { withoutLastBackup: false });
        await call("DELETE", "/volumes/volume?withoutLastBackup=true");
        expect(mocks.remove).toHaveBeenLastCalledWith("volume", { withoutLastBackup: true });
        mocks.resolve.mockResolvedValue({
            rows: { row: { id: "attached", appId: "app-a", sharedVolumeId: "original" } },
            subject: {},
        });
        expect((await call("DELETE", "/volumes/attached")).body).toEqual({
            appId: "app-a",
            detached: true,
            deleted: true,
        });
        expect(mocks.remove).toHaveBeenLastCalledWith("attached", { withoutLastBackup: false });
    });

    it("says what deleting a Volume keeps", async () => {
        const plan = { takesLastBackup: true, backups: 2, keptUntil: new Date("2026-12-18T10:00:00Z") };
        mocks.removal.mockResolvedValue(plan);
        expect((await call("GET", "/volumes/volume/removal")).status).toBe(200);
        expect(mocks.removal).toHaveBeenCalledWith("volume");
    });

    it("packs a Volume and issues the download ticket to the person", async () => {
        mocks.pack.mockResolvedValue("volume.tar.gz");
        mocks.issue.mockReturnValue("ticket");
        expect((await call("POST", "/volumes/volume/download", {})).body).toEqual({ ticket: "ticket" });
        expect(mocks.issue).toHaveBeenCalledWith("user-1", "volume.tar.gz");
    });

    it("says how far a download is to the person whose ticket it is", async () => {
        const progress = { state: "PREPARING", receivedBytes: 42, error: null };
        mocks.progress.mockResolvedValue(progress);
        mocks.verify.mockReturnValueOnce("volume.tar.gz").mockReturnValueOnce(null);
        expect((await call("GET", "/prepared-download?ticket=ticket")).body).toEqual(progress);
        expect(mocks.verify).toHaveBeenCalledWith("user-1", "ticket");
        expect(mocks.progress).toHaveBeenCalledExactlyOnceWith("volume.tar.gz");

        expect(await call("GET", "/prepared-download?ticket=another")).toMatchObject({
            status: 400,
            body: { detail: "This download expired. Prepare it again." },
        });
        expect(mocks.progress).toHaveBeenCalledOnce();
    });
});

describe("reads about an App's storage", () => {
    it("answers the Volumes' usage and the shareable Volumes", async () => {
        mocks.usage.mockResolvedValue([{ volumeId: "volume", usedBytes: 10 }]);
        mocks.shareable.mockResolvedValue([{ id: "v", containerMountPath: "/d", size: 1, app: { name: "db" } }]);
        expect((await call("GET", "/apps/app-a/volumes/usage")).body).toEqual([{ volumeId: "volume", usedBytes: 10 }]);
        expect(mocks.usage).toHaveBeenCalledWith("app-a");
        expect((await call("GET", "/apps/app-a/volumes/shareable")).body).toHaveLength(1);
        expect(mocks.shareable).toHaveBeenCalledWith("production", "app-a");
    });
});

describe("file mounts", () => {
    it("saves and deletes only the App's own file mounts", async () => {
        mocks.findFileMount.mockResolvedValueOnce({ id: "mount" });
        await call("POST", "/apps/app-a/file-mounts", { containerMountPath: "/c.json", content: "{}", id: "mount" });
        expect(mocks.saveFileMount).toHaveBeenCalledWith({
            containerMountPath: "/c.json",
            content: "{}",
            appId: "app-a",
            id: "mount",
        });

        mocks.findFileMount.mockResolvedValueOnce(null);
        expect((await call("DELETE", "/apps/app-a/file-mounts?fileMountId=other")).status).toBe(404);
        expect(mocks.removeFileMount).not.toHaveBeenCalled();

        mocks.findFileMount.mockResolvedValueOnce({ id: "mount" });
        expect((await call("DELETE", "/apps/app-a/file-mounts?fileMountId=mount")).status).toBe(200);
        expect(mocks.removeFileMount).toHaveBeenCalledWith("mount");
    });
});

describe("restore points", () => {
    it("lists the Volume's restore points with their sizes as numbers", async () => {
        const createdAt = new Date("2026-12-08T10:00:00Z");
        mocks.snapshots.mockResolvedValue([
            {
                id: "s-1",
                kind: "RESTORE_POINT",
                label: "before upgrade",
                state: "READY",
                sizeBytes: BigInt(4096),
                error: null,
                createdAt,
            },
        ]);
        const { status, body } = await call("GET", "/volumes/volume/restore-points");
        expect(status).toBe(200);
        expect(body).toEqual([
            expect.objectContaining({ id: "s-1", label: "before upgrade", sizeBytes: 4096, state: "READY" }),
        ]);
        expect(mocks.snapshots).toHaveBeenCalledWith(expect.any(String), "volume");
    });

    it("takes one of an attached Volume's original, with its label", async () => {
        mocks.resolve.mockResolvedValue({
            rows: { row: { id: "attached", appId: "app-a", sharedVolumeId: "original" } },
            subject: {},
        });
        mocks.take.mockResolvedValue({ id: "s-2" });
        const { status, body } = await call("POST", "/volumes/attached/restore-points", { label: "nightly" });
        expect([status, body]).toEqual([200, { id: "s-2" }]);
        expect(mocks.take).toHaveBeenCalledWith(expect.anything(), "original", "RESTORE_POINT", { label: "nightly" });
    });

    it("restores a restore point of the Volume it names, and deletes one", async () => {
        mocks.resolve.mockResolvedValue({
            rows: { row: { id: "s-1", volumeId: "volume", app: { id: "app-a" } } },
            subject: {},
        });
        expect((await call("POST", "/restore-points/s-1/restore", {})).status).toBe(200);
        expect(mocks.restoreSnapshot).toHaveBeenCalledWith(expect.any(String), "s-1");
        expect(mocks.audit).toHaveBeenCalledWith(
            expect.objectContaining({ targetType: "VOLUME", targetId: "volume" }),
            { snapshotId: "s-1" },
        );
        expect((await call("DELETE", "/restore-points/s-1")).status).toBe(200);
        expect(mocks.removeSnapshot).toHaveBeenCalledWith(expect.any(String), "s-1");
    });
});

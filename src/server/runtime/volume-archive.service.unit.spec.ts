import fs from "node:fs/promises";
import path from "node:path";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";

const mocks = vi.hoisted(() => ({ volume: vi.fn(), replicas: vi.fn(), archive: vi.fn(), volumeArchive: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { appVolume: { findFirstOrThrow: mocks.volume } } } }));
vi.mock("./runtime-client", () => ({
    default: {
        liveReplicas: mocks.replicas,
        archive: mocks.archive,
        volumeArchive: mocks.volumeArchive,
    },
}));

import { PathUtils } from "../utils/path.utils";
import volumeArchiveService from "./volume-archive.service";

mockPathUtilsForTests();
const replica = (id: string, phase: string) => ({
    id,
    replicaId: id,
    appId: "app-1",
    environmentId: "env-1",
    serverId: "server-1",
    phase,
    ready: phase === "RUNNING",
    restarts: 0,
});
const stream = (bytes: number[]) => new Response(new Uint8Array(bytes)).body;

describe("volume archives", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.volume.mockResolvedValue({
            containerMountPath: "/data",
            app: { id: "app-1", name: "files" },
            handle: "handle-1",
            serverId: "server-1",
            state: "READY",
            sharedVolume: null,
        });
    });

    it("writes the running Replica's archive of the Volume's mount path for the download", async () => {
        mocks.replicas.mockResolvedValue([replica("r-old", "BACKOFF"), replica("r-new", "RUNNING")]);
        mocks.archive.mockResolvedValue(stream([0x1f, 0x8b, 8]));
        const name = await volumeArchiveService.prepareDownload("volume-1");
        expect(mocks.archive).toHaveBeenCalledWith(
            expect.objectContaining({ replicaId: "r-new" }),
            "/data",
            expect.any(AbortSignal),
        );
        const written = await fs.readFile(path.join(PathUtils.tempVolumeDownloadPath, name));
        expect([...written]).toEqual([0x1f, 0x8b, 8]);
    });

    it("reads the Volume's image on its Server when no Replica runs, the original's for an attached Volume", async () => {
        mocks.replicas.mockResolvedValue([replica("r-old", "BACKOFF")]);
        mocks.volume.mockResolvedValue({
            containerMountPath: "/data",
            app: { id: "app-1", name: "files" },
            handle: "own",
            serverId: null,
            state: "PENDING",
            sharedVolume: { handle: "original", serverId: "server-2", state: "READY" },
        });
        mocks.volumeArchive.mockResolvedValue(stream([0x1f, 0x8b, 9]));
        const name = await volumeArchiveService.prepareDownload("volume-1");
        expect(mocks.volumeArchive).toHaveBeenCalledWith(
            { volumeHandle: "original", serverId: "server-2" },
            expect.any(AbortSignal),
        );
        expect(mocks.archive).not.toHaveBeenCalled();
        expect([...(await fs.readFile(path.join(PathUtils.tempVolumeDownloadPath, name)))]).toEqual([0x1f, 0x8b, 9]);
    });

    it("says when the Volume has no image yet, and leaves no partial file when the Server fails", async () => {
        mocks.replicas.mockResolvedValue([replica("r-old", "BACKOFF")]);
        mocks.volume.mockResolvedValue({
            containerMountPath: "/data",
            app: { id: "app-1", name: "files" },
            handle: "own",
            serverId: null,
            state: "PENDING",
            sharedVolume: null,
        });
        await expect(volumeArchiveService.prepareDownload("volume-1")).rejects.toThrow("has not been made on a Server");
        mocks.replicas.mockResolvedValue([replica("r-new", "RUNNING")]);
        mocks.archive.mockResolvedValue(
            new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array([1, 2]));
                    controller.error(new Error("connection reset"));
                },
            }),
        );
        const before = await fs.readdir(PathUtils.tempVolumeDownloadPath).catch(() => []);
        await expect(volumeArchiveService.prepareDownload("volume-1")).rejects.toThrow("connection reset");
        await expect(fs.readdir(PathUtils.tempVolumeDownloadPath)).resolves.toEqual(before);
    });
});

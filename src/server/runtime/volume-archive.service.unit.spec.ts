import fs from "node:fs/promises";
import path from "node:path";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import { ServiceException } from "@/shared/model/service.exception.model";

const mocks = vi.hoisted(() => ({
    volume: vi.fn(),
    returned: vi.fn(),
    replicas: vi.fn(),
    archive: vi.fn(),
    volumeArchive: vi.fn(),
    returnedImage: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: { appVolume: { findFirstOrThrow: mocks.volume }, returnedVolume: { findUnique: mocks.returned } },
    },
}));
vi.mock("./runtime-client", () => ({
    default: {
        liveReplicas: mocks.replicas,
        archive: mocks.archive,
        volumeArchive: mocks.volumeArchive,
        returnedImage: mocks.returnedImage,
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
const fileOf = (name: string) => path.join(PathUtils.tempVolumeDownloadPath, name);
const settled = (name: string) =>
    vi.waitFor(async () => {
        const progress = await volumeArchiveService.progress(name);
        expect(progress.state).not.toBe("PREPARING");
        return progress;
    });
/** An archive whose bytes the test sends, as a Server on a slow link does. */
function slowArchive() {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    return { readable, writer };
}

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
        expect(await settled(name)).toEqual({ state: "READY", receivedBytes: 3, error: null });
        expect(mocks.archive).toHaveBeenCalledWith(
            expect.objectContaining({ replicaId: "r-new" }),
            "/data",
            expect.any(AbortSignal),
        );
        expect([...(await fs.readFile(fileOf(name)))]).toEqual([0x1f, 0x8b, 8]);
    });

    it("answers before the files arrived, and says how far they are", async () => {
        mocks.replicas.mockResolvedValue([replica("r-new", "RUNNING")]);
        const { readable, writer } = slowArchive();
        mocks.archive.mockResolvedValue(readable);

        const name = await volumeArchiveService.prepareDownload("volume-1");
        expect(await volumeArchiveService.progress(name)).toEqual({
            state: "PREPARING",
            receivedBytes: 0,
            error: null,
        });
        await writer.write(new Uint8Array([1, 2, 3, 4]));
        await vi.waitFor(async () =>
            expect(await volumeArchiveService.progress(name)).toMatchObject({ state: "PREPARING", receivedBytes: 4 }),
        );
        await writer.close();
        expect(await settled(name)).toEqual({ state: "READY", receivedBytes: 4, error: null });
    });

    it("says a preparation stopped when the process that ran it is gone", async () => {
        await fs.mkdir(PathUtils.tempVolumeDownloadPath, { recursive: true });
        await fs.writeFile(fileOf("left.tar.gz.part"), "half");
        const longAgo = new Date(Date.now() - 5 * 60_000);
        await fs.utimes(fileOf("left.tar.gz.part"), longAgo, longAgo);
        expect(await volumeArchiveService.progress("left.tar.gz")).toEqual({
            state: "FAILED",
            receivedBytes: 4,
            error: "Fastploy restarted while it prepared this download. Try again.",
        });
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
        await settled(name);
        expect([...(await fs.readFile(fileOf(name)))]).toEqual([0x1f, 0x8b, 9]);
    });

    it("writes a returned copy's image from the Server that keeps it", async () => {
        const returned = { serverId: "server-2", returnedAt: new Date(), server: { name: "one" } };
        mocks.returnedImage.mockImplementation(async () => ({ body: stream([0x1f, 0x8b, 7]) }));
        // Its 7 days start once it returned, and until then it has no end.
        for (const expiresAt of [new Date(Date.now() + 60_000), null]) {
            mocks.returned.mockResolvedValue({ ...returned, expiresAt });
            const name = await volumeArchiveService.prepareReturnedDownload("handle-9");
            expect(name).toMatch(/^[0-9a-f-]{36}\.img\.gz$/);
            expect(await settled(name)).toEqual({ state: "READY", receivedBytes: 3, error: null });
            expect([...(await fs.readFile(fileOf(name)))]).toEqual([0x1f, 0x8b, 7]);
        }
        expect(mocks.returned).toHaveBeenCalledWith(expect.objectContaining({ where: { handle: "handle-9" } }));
        expect(mocks.returnedImage).toHaveBeenCalledWith(
            { volumeHandle: "handle-9", serverId: "server-2" },
            expect.any(AbortSignal),
        );
    });

    it.each([
        ["is unknown", null],
        ["was not returned yet", { serverId: "server-2", returnedAt: null, expiresAt: null }],
        [
            "is past its 7 days",
            { serverId: "server-2", returnedAt: new Date(0), expiresAt: new Date(Date.now() - 1_000) },
        ],
    ])("reads no returned copy that %s", async (_case, copy) => {
        mocks.returned.mockResolvedValue(copy);
        await expect(volumeArchiveService.prepareReturnedDownload("handle-9")).rejects.toThrow(
            "This copy is not on its Server: it was not returned yet, or it was deleted.",
        );
        expect(mocks.returnedImage).not.toHaveBeenCalled();
    });

    it("says when the Volume has no image yet", async () => {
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
    });

    it.each([
        [
            new Error("connection reset"),
            "The connection to the Server broke before all files arrived. Check that the Server is connected, then try again.",
        ],
        [
            Object.assign(new Error("ENOSPC: write"), { code: "ENOSPC" }),
            "Fastploy has no room to prepare this download right now. Try again in 15 minutes.",
        ],
        [new ServiceException("Server a is offline."), "Server a is offline."],
    ])("says what happened after %s, and keeps no partial file", async (failure, words) => {
        const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.replicas.mockResolvedValue([replica("r-new", "RUNNING")]);
        mocks.archive.mockResolvedValue(
            new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array([1, 2]));
                    controller.error(failure);
                },
            }),
        );
        const name = await volumeArchiveService.prepareDownload("volume-1");
        expect(await settled(name)).toEqual({ state: "FAILED", receivedBytes: 0, error: words });
        await expect(fs.stat(fileOf(name))).rejects.toThrow("ENOENT");
        await expect(fs.stat(fileOf(`${name}.part`))).rejects.toThrow("ENOENT");
        expect(logged).toHaveBeenCalledWith(expect.stringContaining(name), failure);
    });
});

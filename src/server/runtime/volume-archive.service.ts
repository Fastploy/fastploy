import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { MAX_DOWNLOAD_BYTES, reserveDownload } from "../utils/download-limits.utils";
import { PathUtils } from "../utils/path.utils";
import runtimeClient from "./runtime-client";

const ARCHIVE_TIMEOUT_MS = 15 * 60 * 1000;

const imageSelect = { handle: true, serverId: true, state: true } as const;

function limited(limit: number) {
    let total = 0;
    return new Transform({
        transform(chunk: Buffer, _encoding, done) {
            total += chunk.length;
            done(total > limit ? new ServiceException("The Volume's files exceed the download limit.") : null, chunk);
        },
    });
}

/** From the running Replica when there is one, else from a snapshot of the Volume's image on its Server. */
class VolumeArchiveService {
    async prepareDownload(volumeId: string) {
        const volume = await dataAccess.client.appVolume.findFirstOrThrow({
            where: { id: volumeId },
            select: {
                containerMountPath: true,
                app: { select: { id: true, name: true } },
                ...imageSelect,
                sharedVolume: { select: imageSelect },
            },
        });
        const replicas = await runtimeClient.liveReplicas(volume.app.id);
        const running = replicas.find(({ phase }) => phase === "RUNNING");
        const image = volume.sharedVolume ?? volume;
        if (!running && (!image.serverId || !["READY", "RESIZING"].includes(image.state))) {
            throw new ServiceException(
                `${volume.app.name}'s Volume has not been made on a Server yet, so it holds no files to download.`,
            );
        }
        return this.write(PathUtils.volumeDownloadZipPath(randomUUID()), (signal) =>
            running
                ? runtimeClient.archive(running, volume.containerMountPath, signal)
                : runtimeClient.volumeArchive(
                      { volumeHandle: image.handle, serverId: image.serverId as string },
                      signal,
                  ),
        );
    }

    /** Only a copy already returned, within its 7 days, is read. */
    async prepareReturnedDownload(handle: string) {
        const copy = await dataAccess.client.returnedVolume.findUnique({
            where: { handle },
            select: { serverId: true, returnedAt: true, expiresAt: true, server: { select: { name: true } } },
        });
        if (!copy?.returnedAt || (copy.expiresAt && copy.expiresAt <= new Date()))
            throw new ServiceException("This copy is not on its Server: it was not returned yet, or it was deleted.");
        const downloadPath = path.join(PathUtils.tempVolumeDownloadPath, `${randomUUID()}.img.gz`);
        return this.write(downloadPath, async (signal) => {
            const { body } = await runtimeClient.returnedImage(
                { volumeHandle: handle, serverId: copy.serverId },
                signal,
            );
            return body;
        });
    }

    private async write(downloadPath: string, open: (signal: AbortSignal) => Promise<unknown>) {
        await mkdir(PathUtils.tempVolumeDownloadPath, { recursive: true });
        const release = await reserveDownload(downloadPath);
        try {
            const stream = await open(AbortSignal.timeout(ARCHIVE_TIMEOUT_MS));
            await pipeline(
                Readable.fromWeb(stream as NodeReadableStream),
                limited(MAX_DOWNLOAD_BYTES),
                createWriteStream(downloadPath, { mode: 0o600 }),
            );
        } catch (error) {
            await rm(downloadPath, { force: true });
            throw error;
        } finally {
            release();
        }
        return path.basename(downloadPath);
    }
}

const volumeArchiveService = new VolumeArchiveService();
export default volumeArchiveService;

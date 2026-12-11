import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { PREPARE_DOWNLOAD_MS, type PreparedDownload } from "@/shared/contracts/app/app-storage";
import { ServiceException } from "@/shared/model/service.exception.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import dataAccess from "../adapters/db.client";
import { downloadFailureOf, downloadPartOf, MAX_DOWNLOAD_BYTES, reserveDownload } from "../utils/download-limits.utils";
import { PathUtils } from "../utils/path.utils";
import runtimeClient from "./runtime-client";

/** A part's time is set this often, however slowly its bytes come. */
const ALIVE_EVERY_MS = 5_000;
/** A part nobody touched for this long belongs to a process that ended. */
const ABANDONED_MS = 60_000;

const TOOK_TOO_LONG =
    "The files took longer than an hour to arrive, so Fastploy stopped. Check the Server's connection, then try again.";

const imageSelect = { handle: true, serverId: true, state: true } as const;

/** What a person can act on; the cause itself goes to the log. */
function failureWords(error: unknown) {
    if (error instanceof ServiceException) return error.message;
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOSPC")
        return "Fastploy has no room to prepare this download right now. Try again in 15 minutes.";
    return "The connection to the Server broke before all files arrived. Check that the Server is connected, then try again.";
}

function limited(limit: number) {
    let total = 0;
    return new Transform({
        transform(chunk: Buffer, _encoding, done) {
            total += chunk.length;
            done(total > limit ? new ServiceException("The Volume's files exceed the download limit.") : null, chunk);
        },
    });
}

/**
 * From the running Replica when there is one, else from a snapshot of the Volume's image on its Server.
 *
 * Over a Server's slow link that takes longer than a proxy holds a request open, so each `prepare…` answers the file's
 * name at once and `progress` says how far it is. The files themselves hold that state, which every API process
 * reads: the part while it grows, the finished file, or why there is none.
 */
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
        return this.start(PathUtils.volumeDownloadZipPath(randomUUID()), (signal) =>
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
        return this.start(downloadPath, async (signal) => {
            const { body } = await runtimeClient.returnedImage(
                { volumeHandle: handle, serverId: copy.serverId },
                signal,
            );
            return body;
        });
    }

    async progress(fileName: string): Promise<PreparedDownload> {
        const downloadPath = path.join(PathUtils.tempVolumeDownloadPath, fileName);
        // The part first: it goes only once the finished file or the failure is there.
        const part = await stat(downloadPartOf(downloadPath)).catch(() => undefined);
        if (part && Date.now() - part.mtimeMs < ABANDONED_MS)
            return { state: "PREPARING", receivedBytes: part.size, error: null };
        const file = await stat(downloadPath).catch(() => undefined);
        if (file) return { state: "READY", receivedBytes: file.size, error: null };
        const error = await readFile(downloadFailureOf(downloadPath), "utf8").catch(
            () => "Fastploy restarted while it prepared this download. Try again.",
        );
        return { state: "FAILED", receivedBytes: part?.size ?? 0, error };
    }

    private async start(downloadPath: string, open: (signal: AbortSignal) => Promise<unknown>) {
        await mkdir(PathUtils.tempVolumeDownloadPath, { recursive: true });
        const release = await reserveDownload(downloadPartOf(downloadPath));
        try {
            await writeFile(downloadPartOf(downloadPath), "", { mode: 0o600 });
        } catch (error) {
            release();
            throw error;
        }
        CatchUtils.detach(this.write(downloadPath, open).finally(release), "[VolumeArchive] Keeping a download failed");
        return path.basename(downloadPath);
    }

    private async write(downloadPath: string, open: (signal: AbortSignal) => Promise<unknown>) {
        const part = downloadPartOf(downloadPath);
        const touch = () => void utimes(part, new Date(), new Date()).catch(() => undefined);
        const alive = setInterval(touch, ALIVE_EVERY_MS);
        const signal = AbortSignal.timeout(PREPARE_DOWNLOAD_MS);
        try {
            await pipeline(
                Readable.fromWeb((await open(signal)) as NodeReadableStream),
                limited(MAX_DOWNLOAD_BYTES),
                createWriteStream(part, { flags: "r+" }),
                { signal },
            );
            await rename(part, downloadPath);
        } catch (error) {
            console.warn(`[VolumeArchive] ${path.basename(downloadPath)} was not prepared.`, error);
            // A full disk has no room for the words until the part's bytes go.
            await truncate(part).catch(() => undefined);
            const words = signal.aborted ? TOOK_TOO_LONG : failureWords(error);
            await writeFile(downloadFailureOf(downloadPath), words, { mode: 0o600 });
            await rm(part, { force: true });
        } finally {
            clearInterval(alive);
        }
    }
}

const volumeArchiveService = new VolumeArchiveService();
export default volumeArchiveService;

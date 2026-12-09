import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { bind } from "@/api/bind";
import downloadTicketService from "@/server/platform/download-ticket.service";
import { DOWNLOAD_TIMEOUT_MS, MAX_DOWNLOAD_BYTES, reserveDownloadResponse } from "@/server/utils/download-limits.utils";
import { PathUtils } from "@/server/utils/path.utils";
import { streamContracts } from "@/shared/contracts/raw/streams";
import { ServiceException } from "@/shared/model/service.exception.model";

/** A missing or expired ticket, or a file that is gone, answers plain text, since the browser shows it as a page. */
export const volumeDataDownloadRoute = bind(
    streamContracts.downloadVolumeData,
    async ({ identity, query, request }) => {
        const session = identity.session;
        const { ticket } = query;
        try {
            if (!ticket) throw new ServiceException("No download ticket provided.");
            const fileName = downloadTicketService.verify(session.userId, ticket);
            if (!fileName) throw new ServiceException("Download ticket is invalid or expired.");

            if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(tar|img)\.gz$/.test(fileName) || fileName.includes("..")) {
                throw new ServiceException("Invalid file name.");
            }

            const dirOfTempDoanloadedData = PathUtils.tempVolumeDownloadPath;
            const tarPath = path.join(dirOfTempDoanloadedData, fileName);
            const stat = await fs.stat(tarPath).catch(() => {
                throw new ServiceException(`File ${fileName} does not exist.`);
            });
            if (!stat.isFile() || stat.size > MAX_DOWNLOAD_BYTES)
                throw new ServiceException("Download exceeds size limit.");
            const release = reserveDownloadResponse(session.userId);
            // The stream ends itself when the client disconnects or the download runs past its time limit.
            const source = createReadStream(tarPath, {
                end: Math.max(0, stat.size - 1),
                highWaterMark: 64 * 1024,
                signal: AbortSignal.any([request.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
            });
            source.once("close", release);
            return new Response(Readable.toWeb(source) as ReadableStream<Uint8Array>, {
                headers: {
                    "Content-Type": "application/gzip",
                    "Content-Length": String(stat.size),
                    // A copy kept apart after a restore elsewhere is its Volume's image.
                    "Content-Disposition": `attachment; filename="${fileName.endsWith(".img.gz") ? "volume-copy.img.gz" : "volume-data.tar.gz"}"`,
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                },
            });
        } catch (error) {
            return downloadErrorResponse(error);
        }
    },
);

function downloadErrorResponse(error: unknown) {
    if (error instanceof ServiceException) return failure(404, "Download not found.");
    return failure(500, "Download failed.");
}

function failure(status: number, message: string) {
    return new Response(message, {
        status,
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
}

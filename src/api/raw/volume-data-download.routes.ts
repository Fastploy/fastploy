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
import { byteRangeOf } from "./byte-range.utils";

const EXPIRED = "This download expired. Prepare it again in the App's Storage settings.";

/** What cannot be sent answers in plain text, which the browser shows in the tab the link opened. */
export const volumeDataDownloadRoute = bind(
    streamContracts.downloadVolumeData,
    async ({ identity, query, request }) => {
        try {
            const fileName = query.ticket && downloadTicketService.verify(identity.session.userId, query.ticket);
            if (!fileName || !/^[a-zA-Z0-9_-]+\.(tar|img)\.gz$/.test(fileName)) return failure(404, EXPIRED);
            return await sendFile(fileName, identity.session.userId, request);
        } catch (error) {
            if (error instanceof ServiceException) return failure(429, error.message);
            console.error("[VolumeDownload] A prepared file was not sent.", error);
            return failure(500, "Fastploy could not read the prepared file. Prepare it again.");
        }
    },
);

/** A browser whose transfer broke asks for the bytes it lacks, so the file goes on where it stopped. */
async function sendFile(fileName: string, userId: string, request: Request) {
    const filePath = path.join(PathUtils.tempVolumeDownloadPath, fileName);
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (!stat?.isFile() || stat.size > MAX_DOWNLOAD_BYTES) return failure(404, EXPIRED);
    const etag = `"${fileName}"`;
    const range = byteRangeOf(request.headers, { size: stat.size, etag });
    if (range === "unsatisfiable")
        return failure(416, "This download has no more bytes to send.", { "Content-Range": `bytes */${stat.size}` });
    const { start, end } = range ?? { start: 0, end: Math.max(0, stat.size - 1) };
    const release = reserveDownloadResponse(userId);
    // Asked for now, so it stays for the rest of a transfer that breaks.
    const keep = () => fs.utimes(filePath, new Date(), new Date()).catch(() => undefined);
    await keep();
    // The stream ends itself when the client disconnects or the download runs past its time limit.
    const source = createReadStream(filePath, {
        start,
        end,
        highWaterMark: 64 * 1024,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
    });
    source.once("close", () => {
        release();
        void keep();
    });
    return new Response(Readable.toWeb(source) as ReadableStream<Uint8Array>, {
        status: range ? 206 : 200,
        headers: {
            "Content-Type": "application/gzip",
            "Content-Length": String(stat.size === 0 ? 0 : end - start + 1),
            ...(range ? { "Content-Range": `bytes ${start}-${end}/${stat.size}` } : {}),
            "Accept-Ranges": "bytes",
            ETag: etag,
            // A copy kept apart after a restore elsewhere is its Volume's image.
            "Content-Disposition": `attachment; filename="${fileName.endsWith(".img.gz") ? "volume-copy.img.gz" : "volume-data.tar.gz"}"`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    });
}

function failure(status: number, message: string, headers: Record<string, string> = {}) {
    return new Response(message, {
        status,
        headers: { ...headers, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
}

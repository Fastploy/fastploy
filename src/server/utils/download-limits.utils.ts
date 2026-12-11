import fs from "node:fs/promises";
import path from "node:path";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { PathUtils } from "./path.utils";

export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
/** Long enough for the largest file at 300 KB a second. */
export const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;
/** Since it was finished, or last asked for, so a transfer that broke can go on. */
const KEPT_MS = 15 * 60 * 1000;
/** More than two, since one from a Server on a slow link takes up to an hour. */
const MAX_PREPARING = 4;
const active = new Set<string>();

/** Where a file grows until it is whole, and what says why it never was. */
export const downloadPartOf = (file: string) => `${file}.part`;
export const downloadFailureOf = (file: string) => `${file}.failed`;

export async function reserveDownload(file: string) {
    if (active.size >= MAX_PREPARING || active.has(file))
        throw new ServiceException("Too many downloads. Try again later.");
    active.add(file);
    try {
        await fs.mkdir(PathUtils.tempVolumeDownloadPath, { recursive: true });
        const files = await fs.readdir(PathUtils.tempVolumeDownloadPath, { withFileTypes: true });
        const candidates = files
            .filter((entry) => entry.isFile())
            .map((entry) => path.join(PathUtils.tempVolumeDownloadPath, entry.name))
            .filter((candidate) => !active.has(candidate));
        const kept = await mapConcurrent(candidates, 8, async (candidate) => {
            const stat = await fs.stat(candidate).catch(() => null);
            if (!stat) return false;
            if (Date.now() - stat.mtimeMs <= KEPT_MS) return !candidate.endsWith(".failed");
            await fs.unlink(candidate).catch(() => undefined);
            return false;
        });
        const count = active.size + kept.filter(Boolean).length;
        if (count > 8) throw new ServiceException("Download storage is full. Try again in 15 minutes.");
        return () => {
            active.delete(file);
        };
    } catch (error) {
        active.delete(file);
        throw error;
    }
}

let serving = 0;
const users = new Map<string, number>();
export function reserveDownloadResponse(userId: string) {
    const count = users.get(userId) ?? 0;
    if (serving >= 8 || count >= 2)
        throw new ServiceException("Too many downloads run at once. Wait until one ends, then open this link again.");
    serving++;
    users.set(userId, count + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        serving--;
        const remaining = (users.get(userId) ?? 1) - 1;
        if (remaining) users.set(userId, remaining);
        else users.delete(userId);
    };
}

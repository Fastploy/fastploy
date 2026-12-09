import fs from "node:fs/promises";
import path from "node:path";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { PathUtils } from "./path.utils";

export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const active = new Set<string>();
export async function reserveDownload(file: string) {
    if (active.size >= 2 || active.has(file)) throw new ServiceException("Too many downloads. Try again later.");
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
            if (Date.now() - stat.mtimeMs <= 15 * 60 * 1000) return true;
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
    if (serving >= 8 || count >= 2) throw new ServiceException("Too many downloads.");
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

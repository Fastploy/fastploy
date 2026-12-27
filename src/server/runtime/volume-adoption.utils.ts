import type { StorageReport } from "./volume.utils";

export type MovedImage = { serverId: string; handle: string; sizeBytes: number; at: string };

/** By `AppVolume`, the image the last move made of it, those in `givenUp` left out. */
export function newestMoved(reports: { serverId: string; report: StorageReport }[], givenUp: ReadonlySet<string>) {
    const newest = new Map<string, MovedImage>();
    for (const { serverId, report } of reports) {
        for (const { id: handle, sizeBytes, moved } of report.volumes) {
            if (!moved || givenUp.has(handle)) continue;
            const known = newest.get(moved.appVolume);
            if (known && Date.parse(known.at) >= Date.parse(moved.at)) continue;
            newest.set(moved.appVolume, { serverId, handle, sizeBytes, at: moved.at });
        }
    }
    return newest;
}

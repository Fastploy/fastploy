import type * as z from "zod";
import type { agentStorageReportZodModel } from "@/shared/agent-protocol/v1/reports";
import { formatBytes } from "@/shared/format/number";

export type StorageReport = z.input<typeof agentStorageReportZodModel>;

const MIB = 1024 * 1024;
/** XFS's 300 MB minimum, rounded up to a MiB. */
const MIN_IMAGE_BYTES = 300 * MIB;

export const imageBytes = (sizeMegabytes: number) => Math.max(sizeMegabytes * MIB, MIN_IMAGE_BYTES);

/** The size in MB of the image a restore makes, which the Volume then has. */
export const restoredMegabytes = (
    restore: { imageSize: number | null },
    volume: { size: number; imageSize: number | null },
) => restore.imageSize ?? Math.max(volume.size, volume.imageSize ?? 0);

/** What the Agent says when it refuses an image for room (`ErrNoRoom`, agent/internal/volumes/image/store.go). */
export const NO_ROOM = "does not fit";

export const refusedForRoom = (error: string | null) => error?.includes(NO_ROOM) ?? false;

/**
 * What a Volume's `stateError` holds once its Server could not make or grow its image: a plain sentence the Storage tab
 * shows, then the Agent's own words, which it folds under "Technical details".
 */
export function volumeFailureDetail(action: "make" | "grow", error: string) {
    const plain = refusedForRoom(error)
        ? `Its Server has no room to ${action} this Volume. Move a Volume to another Server, delete Volumes there, or choose a smaller size, then deploy again.`
        : `Its Server couldn't ${action} this Volume. Deploy the App to try again.`;
    return `${plain}\n${error}`;
}

/** The Agent's own words in a `stateError`, below the sentence `volumeFailureDetail` put first. */
const agentWords = (stateError: string) => stateError.split("\n").slice(1).join("\n").trim();

/** Why an image waits, the same for an App's Volume and every other image a Server makes. */
export const deletionWaitWords = (server: string, image: string) =>
    `Server ${server} is still deleting Volumes to make room for ${image}.`;

/** What the Agent says when it refuses an image something mounts (`ErrInUse`, agent/internal/volumes/image/store.go). */
export const refusedInUse = (error: string | null) => error?.includes("is in use") ?? false;

/**
 * The Agent refuses to delete an image something mounts, such as the Replica of a deleted App that is still stopping,
 * so a deletion waits while its Server's last storage report lists the image mounted, and one refused as in use waits
 * for a report recorded since.
 */
export function deletionFree(
    deletion: { handle: string; inUseAt: Date | null },
    report: StorageReport | null,
    reportedAt: Date | null,
) {
    if (report?.volumes.some(({ id, mounted }) => id === deletion.handle && mounted)) return false;
    return !deletion.inUseAt || (reportedAt !== null && reportedAt >= deletion.inUseAt);
}

export type HeldImages = { handle: string; bytes: number }[];

/**
 * No overcommit: images the report lists that Fastploy does not know, quarantined ones, and the unfinished ones the
 * Agent cannot remove yet count too. Null before the Server reported a mounted volume filesystem.
 */
export function volumeRoom(report: StorageReport | null, held: HeldImages): number | null {
    if (!report?.filesystem) return null;
    const known = new Set(held.map(({ handle }) => handle));
    const unknown = report.volumes
        .filter(({ id }) => !known.has(id))
        .reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
    const orphans = report.orphans.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
    const ours = held.reduce((sum, { bytes }) => sum + bytes, 0);
    return report.filesystem.sizeBytes - ours - unknown - orphans - (report.leftoverBytes ?? 0);
}

/**
 * What a Server's volume filesystem can still be filled with, `reserve` of it kept free: its images are promised their
 * whole size but its restore points take room beside them. `leaving` is deleted first, and the `filling` images take
 * the rest of their size. Null before the Server reported a mounted volume filesystem.
 */
export function spareRoom(
    report: StorageReport | null,
    { reserve, leaving, filling }: { reserve: number; leaving: ReadonlySet<string>; filling: HeldImages },
): number | null {
    if (!report?.filesystem) return null;
    const allocated = new Map(report.volumes.map(({ id, allocatedBytes }) => [id, allocatedBytes]));
    const freed = [...leaving].reduce((sum, handle) => sum + (allocated.get(handle) ?? 0), 0);
    const promised = filling.reduce(
        (sum, { handle, bytes }) => sum + Math.max(bytes - (allocated.get(handle) ?? 0), 0),
        0,
    );
    const { freeBytes, sizeBytes } = report.filesystem;
    return Math.max(Math.floor(freeBytes + freed - promised - sizeBytes * reserve), 0);
}

/** The share of a Server's volume filesystem a Volume move leaves free, and a restore that saved its Volume first. */
export const RESTORE_RESERVE = 0.1;
/** Below it the Agent takes no snapshot, so a restore that saves its Volume last leaves it free, and a Test restore. */
export const SNAPSHOT_RESERVE = 0.2;

export const mountedImages = (report: StorageReport | null) =>
    report?.volumes.flatMap(({ id, mounted }) => (mounted ? [id] : [])) ?? [];

export const unknownImages = (report: StorageReport, known: ReadonlySet<string>) =>
    report.volumes.map(({ id }) => id).filter((id) => !known.has(id));

const readable = (bytes: number) => formatBytes(Math.max(bytes, 0));

export const noRoomWords = (server: string, room: number, needed: number) =>
    `${server} has room for ${readable(room)} more of Volumes, and this needs ${readable(needed)}. Choose a smaller size, move a Volume to another Server, or delete Volumes there.`;

/** Below this share of a Server's volume filesystem free, it is low on Volume space. */
export const VOLUME_SPACE_LOW_BELOW = 0.25;

/** Why the Agent refuses a snapshot (`snapshotRoom`, agent/internal/volumes/image/size.go), as its Server last reported. */
export function snapshotRefusal(report: StorageReport | null): string | undefined {
    const filesystem = report?.filesystem;
    if (!filesystem || filesystem.freeBytes * 5 >= filesystem.sizeBytes) return undefined;
    return `Only ${readable(filesystem.freeBytes)} of its Server's ${readable(filesystem.sizeBytes)} of Volume space is free, and saving the Volume first needs 20%. Delete Volumes or restore points on that Server, then try again.`;
}

export function volumeSpaceWords(filesystem: { sizeBytes: number; freeBytes: number }) {
    const percent = Math.floor((filesystem.freeBytes / filesystem.sizeBytes) * 100);
    return `${percent}% of this Server's Volume space is free (${readable(filesystem.freeBytes)} of ${readable(filesystem.sizeBytes)}). Below 20%, Volume Backups and restore points of its Volumes cannot be taken; below 10%, no new database or Volume is placed there, and Fastploy deletes its restore points, oldest first. Move a database or Volume to another Server, add a Server, or delete Volumes and restore points it no longer needs.`;
}

export function quarantineWords(report: StorageReport) {
    const names = report.orphans.map(({ id }) => id);
    const shown = names.slice(0, 5).join(", ");
    const more = names.length > 5 ? ` and ${names.length - 5} more` : "";
    const total = readable(report.orphans.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0));
    return `This Server keeps ${names.length === 1 ? "a Volume image" : `${names.length} Volume images`} Fastploy does not know (${shown}${more}), ${total} in all. Fastploy never deletes them: they may hold data from before the control plane was restored. Download what you need over SSH from /var/lib/fastploy/volumes/orphan, then remove them there to free the room.`;
}

/** Why a Volume an App's Replicas mount is not made yet: they start only once it is. */
type VolumeWait = "FAILED" | "UNREACHABLE" | "DELETING" | "MAKING";

/** A failed image is made again only by the next deploy, so it ends the rollout at once. */
export function volumeWaitWords(wait: VolumeWait, volume: { path: string; server: string; error: string | null }) {
    const { path, server, error } = volume;
    if (wait !== "FAILED") {
        const words: Record<Exclude<VolumeWait, "FAILED">, string> = {
            UNREACHABLE: `Server ${server} can't be reached, so it has not made the App's Volume at ${path}. Check the Server.`,
            DELETING: deletionWaitWords(server, `the App's Volume at ${path}`),
            MAKING: `Server ${server} has not made the App's Volume at ${path} yet.`,
        };
        return { detail: words[wait], terminal: false };
    }
    const plain = refusedForRoom(error)
        ? `Server ${server} has no room for the App's Volume at ${path}. Move a Volume to another Server, delete Volumes there, or choose a smaller size, then deploy again.`
        : `Server ${server} could not make the App's Volume at ${path}. Deploy again to try once more.`;
    const technical = error && agentWords(error);
    return { detail: technical ? `${plain}\n${technical}` : plain, terminal: true };
}

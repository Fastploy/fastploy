import { SizeConverter } from "@/shared/utils/size-converter.utils";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const BLOCKS_PER_FILE_BYTES = 8 * 1024;

/** What a database writes beside its data while it is restored: its WAL or journal, and the indexes it sorts. */
const DATABASE_OVERHEAD_BYTES = 2 * GIB;

const readable = (bytes: number) => SizeConverter.convertBytesToReadableSize(Math.max(bytes, 0));
const roundedUp = (bytes: number) => Math.ceil(bytes / MIB) * MIB;

/** The codes of a Test restore that ended before it said anything about its Backup. */
const UNTESTED_CODES = ["DISK_FULL", "NO_ROOM_TO_TEST", "SERVER_LOW_ON_SPACE"];
export const isUntested = (errorCode: string | null) => UNTESTED_CODES.includes(errorCode ?? "");

type DumpRestore = {
    dumpBytes: number;
    /** What the database's Volume takes on its Server, and how large it may grow; null without one. */
    volume: { allocatedBytes: number | null; imageBytes: number } | null;
    /** The database's size at the schedule's latest passed Test restore. */
    measuredBytes: number | null;
};

/** What its database's Volume takes is a dump's best measure: the dump is compressed and holds no index. */
export function dumpRestoreBytes({ dumpBytes, volume, measuredBytes }: DumpRestore) {
    if (!volume) return roundedUp(Math.max((measuredBytes ?? 0) * 1.5, dumpBytes * 8) + DATABASE_OVERHEAD_BYTES);
    const size = Math.max(volume.allocatedBytes ?? volume.imageBytes, dumpBytes) * 1.1;
    return roundedUp(Math.min(size, volume.imageBytes) + DATABASE_OVERHEAD_BYTES);
}

/**
 * The image an empty database's Volume needs for its dump, made before the database runs. A dump's WAL and its indexes'
 * sorts grow with its data, and MySQL's binary log holds every row of the dump a second time.
 */
export function emptyDatabaseBytes(
    { dumpBytes, engine }: { dumpBytes: number; engine: string | null },
    volume: { allocatedBytes: number | null; imageBytes: number },
) {
    const data = Math.min(Math.max(volume.allocatedBytes ?? volume.imageBytes, dumpBytes) * 1.1, volume.imageBytes);
    const log = engine === "MYSQL" ? dumpBytes : 0;
    return roundedUp(data + Math.min(data, DATABASE_OVERHEAD_BYTES) + log);
}

type ChainRestore = {
    /** The full Backup first: the bytes each unpacks to, and the database's size as it was taken. */
    chain: readonly { rawSizeBytes: bigint | null; fileBytes: bigint | null }[];
    walBytes: number;
};

/**
 * The runner keeps the database and one incremental Backup at a time, then the database and the WAL it replays, whose
 * changes may grow the database by as much again. The database came from its Volume, so it is no larger than that.
 */
export function chainRestoreBytes({ chain, walBytes }: ChainRestore, volumeImageBytes: number | null) {
    const volume = volumeImageBytes ?? Number.POSITIVE_INFINITY;
    let [database, unpacked, most] = [0, 0, 0];
    for (const { rawSizeBytes, fileBytes } of chain) {
        const backup = Number(rawSizeBytes ?? 0);
        most = Math.max(most, database + backup);
        unpacked += backup;
        database = fileBytes === null ? Math.min(unpacked, volume) : Number(fileBytes);
    }
    const replayed = Math.max(database, Math.min(database + walBytes, volume));
    return roundedUp(Math.max(most, replayed + walBytes) * 1.05 + 256 * MIB);
}

const WAL_SEGMENT_BYTES = 16 * MIB;
/** WAL files are named by timeline, then by the high and the low part of their position, 16 MiB apart. */
const segmentOf = (high: string, low: string) => Number.parseInt(high, 16) * 256 + Number.parseInt(low, 16);

/** The size of the archived WAL from the position `walEnd` on, by the keys of the segments' records. */
export function walBytesFrom(keys: readonly string[], walEnd: string) {
    const [high = "0", low = "0"] = walEnd.split("/");
    const first = segmentOf(high, low.padStart(8, "0").slice(0, 2));
    const segments = new Set(
        keys.flatMap((key) => {
            const name = /\/([0-9A-F]{24})(?:\.partial)?\.wal\.json$/.exec(key)?.[1];
            return name && segmentOf(name.slice(8, 16), name.slice(16)) >= first ? [name] : [];
        }),
    );
    return segments.size * WAL_SEGMENT_BYTES;
}

/**
 * No larger than the Volume, which held the same files, unless some shared blocks there. A Backup whose files were not
 * counted takes all of it.
 */
export function volumeRestoreBytes(
    backup: { fileBytes: bigint | null; fileCount: number | null; excessBytes: bigint | null },
    volumeImageBytes: number,
) {
    if (backup.excessBytes) return roundedUp(volumeImageBytes + Number(backup.excessBytes) * 1.05);
    if (backup.fileBytes === null || backup.fileCount === null) return volumeImageBytes;
    const files = Number(backup.fileBytes) * 1.05 + backup.fileCount * BLOCKS_PER_FILE_BYTES + 512 * MIB;
    return Math.min(roundedUp(files), volumeImageBytes);
}

type TestServer = {
    id: string;
    name: string;
    roomBytes: number;
    /** What the Test restores running there give back once they end. */
    testingBytes: number;
};

/** The first Server with room, a wait for the Test restores that take it, or why it fits nowhere. */
export function chooseTestServer(
    servers: readonly TestServer[],
    neededBytes: number,
): { serverId: string } | { wait: string } | { refusal: string } {
    const fits = servers.find(({ roomBytes }) => roomBytes >= neededBytes);
    if (fits) return { serverId: fits.id };
    const later = servers.find(
        ({ roomBytes, testingBytes }) => testingBytes > 0 && roomBytes + testingBytes >= neededBytes,
    );
    if (later) return { wait: `Waiting for other test restores on ${later.name} to give their disk space back.` };
    const rooms = servers.map(({ name, roomBytes }) => `${name} has ${readable(roomBytes)}`).join(", ");
    return {
        refusal: `Testing this Backup needs ${readable(neededBytes)} of free Volume space on a Server, and none has that much to spare: ${rooms}, with a fifth of its Volume space kept free. Delete Volumes or restore points it no longer needs, or add a Server, then test the Backup again.`,
    };
}

/** A Volume never shrinks, so one its restore made larger says so. */
export const enlargedWords = (path: string, megabytes: number, size: number) =>
    `The Volume at ${path} takes ${readable(megabytes * MIB)} instead of ${readable(size * MIB)}: its restore needs the room, and a Volume never shrinks.`;

/**
 * What a running database's Volume grows by when its restore lacks `shortBytes`: XFS takes 4% of it for itself, the
 * runner keeps 5% of it free, and whole steps keep the next restore from lacking a little again.
 */
export const grownBytes = (shortBytes: number) => Math.ceil((shortBytes * 1.1) / (64 * MIB)) * 64 * MIB;

type Shortage = { server: string; roomBytes: number };

export const tooLargeForVolumeWords = (neededBytes: number, volumeBytes: number, { server, roomBytes }: Shortage) =>
    `This restore needs ${readable(neededBytes)} in the database's Volume, which holds ${readable(volumeBytes)}, and ${server} has ${readable(roomBytes)} of Volume space to spare, with a tenth kept free. Delete Volumes or restore points on that Server, then restore again.`;

export const noRoomToRestoreWords = (
    server: string,
    { roomBytes, neededBytes, reserve }: { roomBytes: number; neededBytes: number; reserve: number },
) =>
    `${server} has ${readable(roomBytes)} of Volume space to spare, with ${Math.round(reserve * 100)}% kept free, and this restore needs ${readable(neededBytes)} beside the current Volume. Nothing was changed. Delete Volumes or restore points on that Server, then restore again.`;

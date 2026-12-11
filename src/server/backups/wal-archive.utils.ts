/** PostgreSQL's segment size, which Fastploy never changes. */
const SEGMENT_BYTES = BigInt(16 * 1024 * 1024);
const SEGMENTS_PER_LOG = BigInt(256);
/** As the runner's walCatchUpLimit: a segment still missing this long after WAL behind it arrived never comes. */
const CATCH_UP_MS = 15 * 60_000;
/**
 * A stream that keeps up confirms its archive every minute (backup-runner's walConfirmInterval). One whose last
 * confirmation is older than this is behind, stalled or gone, so writes may be missing from its archive.
 */
export const CAUGHT_UP_MS = 5 * 60_000;

export const RECORD_SUFFIX = ".wal.json";
const PARTIAL_SUFFIX = ".partial";

/** The Backup a restore starts from: where it ended, and on which timeline. */
export type WalTip = { timelineId: string; walEnd: string };

/**
 * A WAL file the archive holds with its record. A timeline's history says which timeline it left, and where; the
 * segment in progress says up to where it holds WAL.
 */
export type ArchivedWalFile = {
    name: string;
    receivedAt: Date;
    parentTimeline?: number;
    switchLsn?: string;
    reachedLsn?: string;
};

export type WalPosition = { timelineId: number; lsn: string };

export type MissingWal = { segment: string; since: Date };

/** The segment files a restore from the tip can replay, oldest first, and the one missing though WAL after it exists. */
export type UsableWal = { files: ArchivedWalFile[]; missing?: MissingWal };

type TimelineStart = { timeline: number; segment: bigint };

export function lsnValue(lsn: string): bigint | undefined {
    const [high, low, ...rest] = lsn.split("/");
    if (!high || !low || rest.length > 0 || !/^[0-9A-Fa-f]{1,8}$/.test(high) || !/^[0-9A-Fa-f]{1,8}$/.test(low))
        return undefined;
    return (BigInt(`0x${high}`) << BigInt(32)) | BigInt(`0x${low}`);
}

const hex = (value: bigint | number) => value.toString(16).toUpperCase().padStart(8, "0");

const segmentFile = (timeline: number, segment: bigint) =>
    `${hex(timeline)}${hex(segment / SEGMENTS_PER_LOG)}${hex(segment % SEGMENTS_PER_LOG)}`;

const segmentOf = (name: string) => name.replace(PARTIAL_SUFFIX, "");

function parseSegment(name: string): { timeline: number; segment: bigint } | undefined {
    const [, timeline, log, segment] = /^([0-9A-F]{8})([0-9A-F]{8})([0-9A-F]{8})$/.exec(name) ?? [];
    if (!timeline || !log || !segment) return undefined;
    return {
        timeline: Number.parseInt(timeline, 16),
        segment: BigInt(`0x${log}`) * SEGMENTS_PER_LOG + BigInt(`0x${segment}`),
    };
}

function tipPosition(tip: WalTip): TimelineStart | undefined {
    const end = lsnValue(tip.walEnd);
    const timeline = Number(tip.timelineId);
    if (!end || !Number.isInteger(timeline) || timeline < 1) return undefined;
    return { timeline, segment: (end - BigInt(1)) / SEGMENT_BYTES };
}

/** The Backup holds the segment it ended in whole, so a restore needs only the WAL listed after it. */
export function tipSegment(tip: WalTip): string | undefined {
    const position = tipPosition(tip);
    return position && segmentFile(position.timeline, position.segment);
}

/**
 * The WAL a restore from the tip can replay, up to the first segment the archive lacks, along the newest timeline that
 * descends from the tip's. The runner selects the same files before it replays them (backup-runner
 * physicalpostgres/wal_archive.go); its testdata/wal-archives.json holds the cases both agree on.
 */
export function usableWal(files: ArchivedWalFile[], tip: WalTip): UsableWal {
    const position = tipPosition(tip);
    if (!position) return { files: [] };
    const path = newestTimelinePath(position.timeline, files);
    const segments = new Map<string, ArchivedWalFile>();
    for (const file of files) {
        const name = segmentOf(file.name);
        const kept = segments.get(name);
        if (parseSegment(name) && (!kept || kept.name.endsWith(PARTIAL_SUFFIX))) segments.set(name, file);
    }
    const usable: ArchivedWalFile[] = [];
    let next = position.segment + BigInt(1);
    for (;;) {
        const file = segments.get(segmentFile(timelineAt(path, next), next));
        if (!file) break;
        usable.push(file);
        // An unfinished segment's WAL may stop anywhere, so nothing is replayed after it.
        if (file.name.endsWith(PARTIAL_SUFFIX)) break;
        next++;
    }
    const later = [...segments].flatMap(([name, { receivedAt }]) => {
        const at = parseSegment(name);
        return at && at.segment > next && timelineAt(path, at.segment) === at.timeline ? [receivedAt.getTime()] : [];
    });
    if (later.length === 0) return { files: usable };
    const since = new Date(later.reduce((first, at) => Math.min(first, at)));
    return { files: usable, missing: { segment: segmentFile(timelineAt(path, next), next), since } };
}

/** Whether a restore from the tip replays the database's WAL up to the position, given the files it can replay. */
export function holdsWal(usable: ArchivedWalFile[], tip: WalTip, { timelineId, lsn }: WalPosition): boolean {
    const backup = tipPosition(tip);
    const end = lsnValue(lsn);
    if (!backup || !end) return false;
    const segment = (end - BigInt(1)) / SEGMENT_BYTES;
    if (segment <= backup.segment) return timelineId <= backup.timeline;
    const file = usable.find(({ name }) => segmentOf(name) === segmentFile(timelineId, segment));
    if (!file?.name.endsWith(PARTIAL_SUFFIX)) return !!file;
    const reached = file.reachedLsn ? lsnValue(file.reachedLsn) : undefined;
    return reached !== undefined && reached >= end;
}

/** Whether the missing segment never comes: the Backups before it restore no later than it. */
export function isHole(missing: MissingWal | undefined, now: Date): boolean {
    return !!missing && now.getTime() - missing.since.getTime() > CATCH_UP_MS;
}

/** PostgreSQL reads the segment two timelines share from the newer one. */
function timelineAt(path: TimelineStart[], segment: bigint): number {
    return path.findLast((start) => start.segment <= segment)?.timeline ?? path[0].timeline;
}

function newestTimelinePath(base: number, files: ArchivedWalFile[]): TimelineStart[] {
    const histories = new Map(
        files.flatMap(({ name, parentTimeline, switchLsn }) => {
            const switched = switchLsn ? lsnValue(switchLsn) : undefined;
            if (!name.endsWith(".history") || !parentTimeline || switched === undefined) return [];
            return [[Number.parseInt(name, 16), { parentTimeline, segment: switched / SEGMENT_BYTES }] as const];
        }),
    );
    const start: TimelineStart = { timeline: base, segment: BigInt(0) };
    for (const newest of [...histories.keys()].sort((a, b) => b - a)) {
        const path: TimelineStart[] = [];
        let timeline = newest;
        for (let history = histories.get(timeline); history && timeline !== base; history = histories.get(timeline)) {
            // A parent is always older, so a damaged history cannot make this go round.
            if (history.parentTimeline >= timeline) break;
            path.unshift({ timeline, segment: history.segment });
            timeline = history.parentTimeline;
        }
        if (timeline === base) return [start, ...path];
    }
    return [start];
}

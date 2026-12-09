import { dateFormat } from "@/shared/format/date";

const { formatDateTime } = dateFormat("UTC");

/** Otherwise the WAL stream had fallen behind, and writes the archive never got would be lost silently. */
const ARCHIVE_LAG_MS = 5 * 60_000;
export const RETURNED_KEPT_MS = 7 * 24 * 3_600_000;
export const DEPLOY_WAIT_MS = 30 * 60_000;

export type RecoveryPhase = "RESTORING" | "DEPLOYING" | "DATABASE" | "COMPLETED" | "FAILED";
export const SWAPPED_PHASES: RecoveryPhase[] = ["DEPLOYING", "DATABASE", "COMPLETED"];
export const OPEN_PHASES: RecoveryPhase[] = ["RESTORING", "DEPLOYING", "DATABASE"];

export type RecoverySourceKind = "CONTINUOUS" | "VOLUME_BACKUP" | "DATABASE_BACKUP" | "EMPTY";

export type Candidate = { artifactId: string; at: Date };

/** A database's logical Backup restores into the new, empty database once it runs. */
export function chooseSource(candidates: { continuous?: Candidate; volume?: Candidate; logical?: Candidate }): {
    kind: RecoverySourceKind;
    artifactId: string | null;
    at: Date | null;
} {
    const { continuous, volume, logical } = candidates;
    if (continuous) return { kind: "CONTINUOUS", ...continuous };
    if (logical && (!volume || logical.at > volume.at)) return { kind: "DATABASE_BACKUP", ...logical };
    if (volume) return { kind: "VOLUME_BACKUP", ...volume };
    return { kind: "EMPTY", artifactId: null, at: null };
}

export function archiveLagged(t0: Date, end: Date | undefined): boolean {
    return !end || t0.getTime() - end.getTime() >= ARCHIVE_LAG_MS;
}

export function archiveLaggedWords(server: string, t0: Date, end: Date | undefined): string {
    const ended = end ? `its archive ends at ${formatDateTime(end, true)}` : "its archive holds no WAL yet";
    return `Fastploy did not restore it on another Server by itself: ${ended}, more than 5 minutes before ${server} was lost at ${formatDateTime(t0, true)}, so writes may be missing from it.`;
}

export function lastCommitWords(at: Date | null): string {
    if (!at) return "Its last replayed commit is not known.";
    return `Data up to ${formatDateTime(at, true)}; writes after it never reached the archive.`;
}

export function lostWindowWords(server: string, t0: Date, dataUpTo: Date | null, empty: boolean): string {
    const from = empty
        ? "Every write to a Volume without a Backup is lost: it starts empty."
        : `Writes made after ${dataUpTo ? formatDateTime(dataUpTo, true) : "its Backups"} are not in them.`;
    return `${from} ${server} was lost at ${formatDateTime(t0, true)}; if it is only unreachable, it may still be taking writes, which are kept apart on it and never merged.`;
}

export function oldestDataTime(times: (Date | null)[]): Date | null {
    if (times.length === 0 || times.some((at) => at === null)) return null;
    return new Date(Math.min(...times.map((at) => (at as Date).getTime())));
}

export function bestTarget<T extends { id: string; refusal: string | null; roomBytes: number | null }>(
    targets: T[],
): T | undefined {
    return targets
        .filter(({ refusal }) => !refusal)
        .sort((a, b) => (b.roomBytes ?? 0) - (a.roomBytes ?? 0) || a.id.localeCompare(b.id))[0];
}

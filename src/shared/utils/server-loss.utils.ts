// The dashboard writes these times in the reader's zone; what the server stores or answers is in UTC.
import type { DateFormat } from "@/shared/format/date";

/** A restored Continuous PostgreSQL holds every write until `completeUntil`, which an idle one made long before. */
export function dataUpToWords(
    { formatDateTime }: DateFormat,
    restored: { completeUntil: Date | null; lastCommitAt: Date | null },
): string {
    const last = restored.lastCommitAt && formatDateTime(restored.lastCommitAt, true);
    const until = restored.completeUntil ? formatDateTime(restored.completeUntil, true) : last;
    if (!until) return "Its last replayed commit is not known.";
    const data = `Data up to ${until}; its Backups could not restore the writes after it.`;
    return last && last !== until ? `${data} Its last commit was made at ${last}.` : data;
}

export function lossWindowWords(
    { formatDateTime }: DateFormat,
    loss: { server: string; lostAt: Date; dataUpTo: Date | null; lastCommitAt: Date | null; empty: boolean },
): string {
    const upTo = loss.dataUpTo ? formatDateTime(loss.dataUpTo, true) : "its Backups";
    const last = loss.lastCommitAt && formatDateTime(loss.lastCommitAt, true);
    const from = loss.empty
        ? "Every write to a Volume without a Backup is lost: it starts empty."
        : `Writes made after ${upTo} are not in them${last && last !== upTo ? `; the last one they hold was made at ${last}` : ""}.`;
    return `${from} ${loss.server} was lost at ${formatDateTime(loss.lostAt, true)}; if it is only unreachable, it may still be taking writes, which are kept apart on it and never merged.`;
}

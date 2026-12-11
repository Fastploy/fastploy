// The dashboard writes these times in the reader's zone; what the server stores or answers is in UTC.
import type { DateFormat } from "@/shared/format/date";

export function dataUpToWords({ formatDateTime }: DateFormat, at: Date): string {
    return `Data up to ${formatDateTime(at, true)}; its Backups could not restore the writes after it.`;
}

export function lossWindowWords(
    { formatDateTime }: DateFormat,
    loss: { server: string; lostAt: Date; dataUpTo: Date | null; empty: boolean },
): string {
    const from = loss.empty
        ? "Every write to a Volume without a Backup is lost: it starts empty."
        : `Writes made after ${loss.dataUpTo ? formatDateTime(loss.dataUpTo, true) : "its Backups"} are not in them.`;
    return `${from} ${loss.server} was lost at ${formatDateTime(loss.lostAt, true)}; if it is only unreachable, it may still be taking writes, which are kept apart on it and never merged.`;
}

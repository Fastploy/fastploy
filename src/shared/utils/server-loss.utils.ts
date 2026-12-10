import type { DateFormat } from "@/shared/format/date";

/** The dashboard writes its times in the reader's zone, the REST API in UTC. */
export function lossWindowWords(
    { formatDateTime }: DateFormat,
    loss: { server: string; lostAt: Date; dataUpTo: Date | null; empty: boolean },
): string {
    const from = loss.empty
        ? "Every write to a Volume without a Backup is lost: it starts empty."
        : `Writes made after ${loss.dataUpTo ? formatDateTime(loss.dataUpTo, true) : "its Backups"} are not in them.`;
    return `${from} ${loss.server} was lost at ${formatDateTime(loss.lostAt, true)}; if it is only unreachable, it may still be taking writes, which are kept apart on it and never merged.`;
}

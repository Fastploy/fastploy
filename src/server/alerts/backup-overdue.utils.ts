import { CronExpressionParser } from "cron-parser";

const HOUR_MS = 3600 * 1000;

/**
 * The while is one interval, at least an hour and at most six. This catches what a failed run cannot: a Compute that is
 * gone, a run that never started or never ends.
 */
export function missedBackupSlot(
    schedule: string,
    createdAt: Date,
    lastBackupAt: Date | undefined,
    now: Date,
): Date | undefined {
    const previous = CronExpressionParser.parse(schedule, { currentDate: now, tz: "Etc/UTC" });
    const interval = previous.prev().getTime() - previous.prev().getTime();
    const wait = Math.min(Math.max(interval, HOUR_MS), 6 * HOUR_MS);
    const due = CronExpressionParser.parse(schedule, { currentDate: new Date(now.getTime() - wait), tz: "Etc/UTC" })
        .prev()
        .toDate();
    if (due <= createdAt) return undefined;
    return lastBackupAt && lastBackupAt >= due ? undefined : due;
}

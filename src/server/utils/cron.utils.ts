import { CronExpressionParser } from "cron-parser";

/** The next time a five-field schedule fires after `now`; schedules are UTC, as the worker and the Agents run them. */
export function nextCronRun(schedule: string, now: Date): Date {
    return CronExpressionParser.parse(schedule, { currentDate: now, tz: "Etc/UTC" }).next().toDate();
}

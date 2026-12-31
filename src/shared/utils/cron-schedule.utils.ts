const FIELDS = [
    { name: "minute", min: 0, max: 59 },
    { name: "hour", min: 0, max: 23 },
    { name: "day of month", min: 1, max: 31 },
    { name: "month", min: 1, max: 12 },
    { name: "day of week", min: 0, max: 6 },
] as const;

/**
 * Why a schedule is not five cron fields the Agent's scheduler takes (agent/internal/runtime/schedule.go), or
 * undefined when it is. Five fields cannot run more than once a minute. Numbers only: the Agent rejects `7` for
 * Sunday and the `L`, `W` and `#` extensions other cron parsers take.
 */
export function cronScheduleError(schedule: string): string | undefined {
    const parsed = parseSchedule(schedule);
    if (typeof parsed === "string") return parsed;
    if (!nextRun(parsed, new Date())) return "Choose a schedule that runs within the next five years.";
    return undefined;
}

function parseSchedule(schedule: string) {
    const fields = schedule.trim().split(/\s+/);
    if (fields.length !== 5) return "Use five fields: minute, hour, day of month, month and day of week.";
    const values: number[][] = [];
    for (const [index, field] of FIELDS.entries()) {
        const expanded = fieldValues(fields[index], field.min, field.max);
        if (!expanded) return `The ${field.name} field takes ${field.min}–${field.max}, *, ranges, lists and steps.`;
        values.push(expanded);
    }
    const [minutes, hours, days, months, weekdays] = values;
    const both = fields[2].startsWith("*") || fields[4].startsWith("*");
    return { minutes, hours, days, months, weekdays, both };
}

function fieldValues(field: string, min: number, max: number) {
    const values = new Set<number>();
    for (const part of field.split(",")) {
        const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
        if (!match) return undefined;
        const [, start, end, step] = match;
        const low = Number(start ?? min);
        const high = Number(end ?? (step ? max : (start ?? max)));
        const stride = Number(step ?? 1);
        if (!Number.isSafeInteger(stride) || stride < 1 || low < min || low > high || high > max) return undefined;
        for (let value = low; value <= high; value += stride) values.add(value);
    }
    return [...values].sort((a, b) => a - b);
}

/** The Agent requires both day fields to match when either starts with a star (agent/internal/runtime/schedule.go). */
export function nextJobRun(schedule: string, now: Date): Date | undefined {
    const parsed = parseSchedule(schedule);
    return typeof parsed === "string" ? undefined : nextRun(parsed, now);
}

function nextRun(parsed: Exclude<ReturnType<typeof parseSchedule>, string>, now: Date) {
    const { minutes, hours, days, months, weekdays, both } = parsed;
    const day = new Date(now);
    day.setUTCHours(0, 0, 0, 0);
    const end = Math.floor(now.getTime() / 60_000) * 60_000 + 60_000 + 5 * 366 * 86_400_000;
    for (; day.getTime() < end; day.setUTCDate(day.getUTCDate() + 1)) {
        if (!months.includes(day.getUTCMonth() + 1)) continue;
        const date = days.includes(day.getUTCDate());
        const weekday = weekdays.includes(day.getUTCDay());
        if (both ? !date || !weekday : !date && !weekday) continue;
        const next = firstTime(day, hours, minutes, now);
        if (next && next.getTime() < end) return next;
    }
    return undefined;
}

function firstTime(day: Date, hours: number[], minutes: number[], now: Date) {
    for (const hour of hours) {
        const start = day.getTime() + hour * 3_600_000;
        const minute = minutes.find((value) => start + value * 60_000 > now.getTime());
        if (minute !== undefined) return new Date(start + minute * 60_000);
    }
    return undefined;
}

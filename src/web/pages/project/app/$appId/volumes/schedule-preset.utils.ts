export type SchedulePreset = "hourly" | "daily" | "weekly" | "custom";

/** A schedule as the presets show it. `time` is "HH:MM" in UTC; `weekday` is 0 (Sunday) to 6. */
export type ScheduleParts = { preset: SchedulePreset; time: string; weekday: number };

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const DEFAULT_TIME = "03:00";
const DEFAULT_WEEKDAY = 1;

/** The preset a cron expression matches, with its time and weekday; anything else is Custom. */
export function parseSchedule(cron: string): ScheduleParts {
    const fields = cron.trim().split(/\s+/);
    const custom: ScheduleParts = { preset: "custom", time: DEFAULT_TIME, weekday: DEFAULT_WEEKDAY };
    if (fields.length !== 5) return custom;
    const [minute, hour, day, month, weekday] = fields;
    if (day !== "*" || month !== "*") return custom;
    if (minute === "0" && hour === "*" && weekday === "*") return { ...custom, preset: "hourly" };
    if (!inRange(minute, 59) || !inRange(hour, 23)) return custom;
    const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
    if (weekday === "*") return { preset: "daily", time, weekday: DEFAULT_WEEKDAY };
    if (/^[0-6]$/.test(weekday)) return { preset: "weekly", time, weekday: Number(weekday) };
    return custom;
}

/** The cron expression of a preset; undefined for Custom, whose expression is typed as is. */
export function formatSchedule({ preset, time, weekday }: ScheduleParts): string | undefined {
    if (preset === "custom") return undefined;
    if (preset === "hourly") return "0 * * * *";
    const [hour, minute] = time.split(":").map(Number);
    return `${minute} ${hour} * * ${preset === "weekly" ? weekday : "*"}`;
}

function inRange(field: string, max: number) {
    return /^\d{1,2}$/.test(field) && Number(field) <= max;
}

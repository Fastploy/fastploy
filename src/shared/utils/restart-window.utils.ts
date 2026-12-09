import { dateParts, wallClock } from "@/shared/format/date";

/** A weekly window: day 0 is Sunday, at this hour in this IANA time zone. */
type RestartWindow = { day: number; hour: number; timeZone: string };

/** How long a window stays open for a run to start. */
const WINDOW_HOURS = 2;
const STEP_MS = 15 * 60_000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function opensAt(date: Date, window: RestartWindow) {
    const local = wallClock(date, window.timeZone);
    return local.weekday === window.day && local.hour === window.hour && local.minute === 0;
}

/**
 * The start of the window `now` falls in, or undefined outside one. Quarter-hour steps find the local hour's
 * start in time zones offset by half or three quarters of an hour.
 */
export function currentWindowStart(now: Date, window: RestartWindow): Date | undefined {
    const floored = Math.floor(now.getTime() / STEP_MS) * STEP_MS;
    for (let step = 0; step < (WINDOW_HOURS * 3_600_000) / STEP_MS; step++) {
        const candidate = new Date(floored - step * STEP_MS);
        if (opensAt(candidate, window)) return candidate;
    }
    return undefined;
}

export function nextWindowStart(now: Date, window: RestartWindow): Date {
    const start = Math.floor(now.getTime() / STEP_MS) * STEP_MS + STEP_MS;
    for (let step = 0; step < (8 * 24 * 3_600_000) / STEP_MS; step++) {
        const candidate = new Date(start + step * STEP_MS);
        if (opensAt(candidate, window)) return candidate;
    }
    throw new Error("The window never opens.");
}

/** The first window of a month is the one on its first seven days. */
export function isFirstWindowOfMonth(windowStart: Date, timeZone: string) {
    return wallClock(windowStart, timeZone).day <= 7;
}

/** "Sundays at 03:00 (Europe/Paris)" */
export function describeWindow(window: RestartWindow) {
    return `${WEEKDAYS[window.day]}s at ${String(window.hour).padStart(2, "0")}:00 (${window.timeZone})`;
}

/** "Sunday 27 Sep, 03:00 (America/New_York)": a window start in the window's own time zone. */
export function formatWindowStart(start: Date, timeZone: string) {
    const parts = dateParts(start, timeZone);
    if (!parts) return "";
    return `${parts.weekday} ${parts.day} ${parts.month}, ${parts.hour}:${parts.minute} (${timeZone})`;
}

export const weekdayNames = WEEKDAYS;

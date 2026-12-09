import { wallClock } from "./date";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const NUMBER = /^\d{1,2}$/;
const STEP = /^\*\/(\d+)$/;
const DAY_MS = 86_400_000;

type FixedTime = { hour: number; minute: number; weekday?: number };

/**
 * The local time is the next run's, so it follows daylight saving time. Shapes it can't word stay the expression they
 * are, marked UTC.
 */
export function formatCron(expression: string, timeZone = "UTC", now: Date | number = Date.now()): string {
    const fields = expression.trim().split(/\s+/);
    const words = fields.length === 5 && describeFields(fields);
    if (!words) return `${expression.trim()} (UTC)`;
    const fixed = fixedTime(fields);
    if (!fixed || timeZone === "UTC") return words;
    return `${words} (${localTime(fixed, timeZone, new Date(now).getTime())})`;
}

function describeFields([minute, hour, day, month, weekday]: string[]): string | undefined {
    if (day !== "*" || month !== "*") return undefined;
    if (hour === "*" && weekday === "*") return describeMinutes(minute);
    if (!NUMBER.test(minute)) return undefined;
    const minutes = minute.padStart(2, "0");
    const step = STEP.exec(hour)?.[1];
    if (weekday === "*" && step) return `Every ${step} hours at :${minutes}`;
    if (!NUMBER.test(hour)) return undefined;
    const time = `${hour.padStart(2, "0")}:${minutes} UTC`;
    if (weekday === "*") return `Every day at ${time}`;
    const named = /^[0-6]$/.test(weekday) ? WEEKDAYS[Number(weekday)] : undefined;
    return named && `Every ${named} at ${time}`;
}

function describeMinutes(minute: string): string | undefined {
    if (NUMBER.test(minute)) return `Every hour at :${minute.padStart(2, "0")}`;
    const step = minute === "*" ? "1" : STEP.exec(minute)?.[1];
    if (!step) return undefined;
    return step === "1" ? "Every minute" : `Every ${step} minutes`;
}

/** The others run at times that don't depend on the zone's date. */
function fixedTime([minute, hour, , , weekday]: string[]): FixedTime | undefined {
    if (!NUMBER.test(minute) || !NUMBER.test(hour)) return undefined;
    return { hour: Number(hour), minute: Number(minute), ...(weekday !== "*" && { weekday: Number(weekday) }) };
}

/** With its weekday when that differs from the UTC one. */
function localTime({ hour, minute, weekday }: FixedTime, timeZone: string, now: number) {
    const today = new Date(now);
    let next = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), hour, minute);
    while (next <= now || (weekday !== undefined && new Date(next).getUTCDay() !== weekday)) next += DAY_MS;
    const clock = wallClock(next, timeZone);
    const pad = (value: number) => String(value).padStart(2, "0");
    const time = `${pad(clock.hour)}:${pad(clock.minute)} ${clock.timeZoneName}`;
    return weekday !== undefined && clock.weekday !== weekday ? `${WEEKDAYS[clock.weekday]} ${time}` : time;
}

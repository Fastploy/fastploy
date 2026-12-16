/**
 * Every `Intl.DateTimeFormat` and `toLocale*String` lives under src/shared/format; `tools/ratchet.mjs` counts the files
 * outside it, and that count only falls.
 */
type DateInput = Date | string | number | undefined | null;

// en-US parts: en-GB abbreviates September as "Sept". h23 keeps midnight at 00, not 24. The short zone name
// labels every time ("UTC", "GMT+2", "EDT"), so nobody has to guess which city a bare "07:12" belongs to.
const zoneFormats = new Map<string, Intl.DateTimeFormat>();

function zoneFormat(timeZone: string) {
    let format = zoneFormats.get(timeZone);
    if (!format) {
        format = new Intl.DateTimeFormat("en-US", {
            timeZone,
            weekday: "long",
            day: "numeric",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
            timeZoneName: "short",
        });
        zoneFormats.set(timeZone, format);
    }
    return format;
}

/** Cached data turns dates into strings, so both are read. */
export function dateParts(input: DateInput, timeZone: string) {
    if (input == null || input === "") return undefined;
    const date = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(date.getTime())) return undefined;
    return Object.fromEntries(
        zoneFormat(timeZone)
            .formatToParts(date)
            .map(({ type, value }) => [type, value]),
    );
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `weekday` 0 (Sunday) to 6, `month` 1 to 12. */
export function wallClock(at: Date | number, timeZone: string) {
    const parts = dateParts(at, timeZone);
    if (!parts) throw new Error(`Not a moment: ${String(at)}`);
    return {
        year: Number(parts.year),
        month: MONTHS.indexOf(parts.month) + 1,
        day: Number(parts.day),
        weekday: WEEKDAYS.indexOf(parts.weekday),
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        second: Number(parts.second),
        timeZoneName: parts.timeZoneName,
    };
}

export function isTimeZone(value: string) {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
    } catch {
        return false;
    }
}

export function zoneOffsetMs(at: number, timeZone: string) {
    const clock = wallClock(at, timeZone);
    const wall = new Date(Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second));
    // Date.UTC reads the years 0 to 99, which a date input holds while one is typed, as 1900 to 1999.
    return wall.setUTCFullYear(clock.year) - Math.floor(at / 1000) * 1000;
}

/**
 * The moments a zone's clock reads `wall`, a date input's "2026-10-25T02:30": usually one, none in the hour the clocks
 * skip, and two, the earlier first, in the hour they repeat.
 */
export function wallClockInstants(wall: string, timeZone: string): Date[] {
    const clock = Date.parse(`${wall}Z`);
    if (Number.isNaN(clock)) return [];
    // A day either side lies beyond any offset, so these are the offsets before and after a change near it.
    const offsets = new Set([zoneOffsetMs(clock - DAY, timeZone), zoneOffsetMs(clock + DAY, timeZone)]);
    return [...offsets]
        .map((offset) => clock - offset)
        .filter((at) => at + zoneOffsetMs(at, timeZone) === clock)
        .sort((a, b) => a - b)
        .map((at) => new Date(at));
}

/**
 * "12 Sep 2026, 07:12 UTC" is unambiguous in every locale, unlike 12.09.2026 or 9/12/2026. Text the server stores or
 * emails, such as Alert details, stays in UTC.
 */
export function dateFormat(timeZone: string) {
    return {
        timeZone,
        formatDate(date: DateInput): string {
            const parts = dateParts(date, timeZone);
            return parts ? `${parts.day} ${parts.month} ${parts.year}` : "";
        },
        formatDateTime(date: DateInput, includeSeconds = false): string {
            const parts = dateParts(date, timeZone);
            if (!parts) return "";
            const { day, month, year, hour, minute, second, timeZoneName } = parts;
            return `${day} ${month} ${year}, ${hour}:${minute}${includeSeconds ? `:${second}` : ""} ${timeZoneName}`;
        },
        formatTime(date: DateInput): string {
            const parts = dateParts(date, timeZone);
            return parts ? `${parts.hour}:${parts.minute} ${parts.timeZoneName}` : "";
        },
    };
}

export type DateFormat = ReturnType<typeof dateFormat>;

/** "September 2026", in UTC: a month a date falls in, such as when an operating system's support ends. */
const monthYear = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

export function formatMonthYear(date: Date) {
    return monthYear.format(date);
}

const DAY = 24 * 60 * 60_000;

/** An axis tick in the zone times show in: the time of day over a day or less, the date beyond. */
export function formatChartTime(at: number, spanMs: number, timeZone: string) {
    const parts = dateParts(at, timeZone);
    if (!parts) return "";
    return spanMs > DAY ? `${parts.day} ${parts.month}` : `${parts.hour}:${parts.minute}`;
}

export function formatTooltipTime(at: number, timeZone: string) {
    return dateFormat(timeZone).formatDateTime(at);
}

const timeUnits: [Intl.RelativeTimeFormatUnit & Intl.NumberFormatOptions["unit"], number][] = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
    ["second", 1],
];

function largestUnit(seconds: number) {
    const [unit, size] = timeUnits.find(([, size]) => Math.abs(seconds) >= size) ?? timeUnits[timeUnits.length - 1];
    return { unit, value: Math.trunc(seconds / size) };
}

const relativeTime = new Intl.RelativeTimeFormat("en");
const timeSinceFormats = new Map<string, Intl.NumberFormat>();
for (const [unit] of timeUnits)
    timeSinceFormats.set(unit, new Intl.NumberFormat("en", { style: "unit", unit, unitDisplay: "long" }));

/** "3 minutes ago", "in 2 days"; under a minute ago is "just now"; nothing for a date that is not one. */
export function formatRelativeTime(date: Date | string | number): string {
    const seconds = (new Date(date).getTime() - Date.now()) / 1000;
    if (!Number.isFinite(seconds)) return "";
    if (seconds > -60 && seconds <= 0) return "just now";
    const { unit, value } = largestUnit(seconds);
    return relativeTime.format(value, unit);
}

/** The short ages a dense list shows beside each row: "now", "12m", "3h", "2d", "5w", "4mo", "1y". */
const AGE_UNITS: [string, number][] = [
    ["y", 31_536_000],
    ["mo", 2_592_000],
    ["w", 604_800],
    ["d", 86_400],
    ["h", 3_600],
    ["m", 60],
];

/** How long ago a moment was, in a list's short form: "now" under a minute, "12m", "3h"; nothing for no date. */
export function formatAge(date: Date | string | number): string {
    const seconds = (Date.now() - new Date(date).getTime()) / 1000;
    if (!Number.isFinite(seconds)) return "";
    const unit = AGE_UNITS.find(([, size]) => seconds >= size);
    return unit ? `${Math.floor(seconds / unit[1])}${unit[0]}` : "now";
}

/** How long since a moment, until now or `until`, without a suffix: "12 minutes". */
export function formatTimeSince(date: Date | string | number, until: Date | string | number = Date.now()): string {
    const { unit, value } = largestUnit(Math.max(0, (new Date(until).getTime() - new Date(date).getTime()) / 1000));
    return timeSinceFormats.get(unit)?.format(value) ?? "";
}

/** A running clock for work in progress: 0:42, 1:10, 1:02:05. */
export function formatClock(totalSeconds: number) {
    const seconds = Math.max(0, Math.floor(totalSeconds));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const pad = (value: number) => String(value).padStart(2, "0");
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${minutes}:${pad(seconds % 60)}`;
}

/** A short duration: "45s", "3m 12s". */
export function formatDuration(totalSeconds: number) {
    const seconds = Math.max(0, Math.floor(totalSeconds));
    const minutes = Math.floor(seconds / 60);
    return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

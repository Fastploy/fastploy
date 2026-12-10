export const appLogLevels = ["error", "warning", "success", "info", "debug"] as const;

export type AppLogLevel = (typeof appLogLevels)[number];

export interface ParsedAppLogLine {
    id: string;
    timestamp: Date | null;
    rawTimestamp: string | null;
    message: string;
    level: AppLogLevel;
}

/** Starts the line that says why a log stream ended, in the words of whatever ended it. */
export const LOGS_STOPPED = "[Fastploy] The logs stopped: ";

const ANSI_ESCAPE_PATTERN =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape codes are control characters by definition.
    /\u001B(?:[@-_][0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g;

export function stripAnsi(value: string) {
    return value.replace(ANSI_ESCAPE_PATTERN, "");
}

const levelAliases = new Map<string, AppLogLevel>([
    ["fatal", "error"],
    ["error", "error"],
    ["err", "error"],
    ["warn", "warning"],
    ["warning", "warning"],
    ["success", "success"],
    ["ok", "success"],
    ["debug", "debug"],
    ["trace", "debug"],
    ["verbose", "debug"],
    ["info", "info"],
    ["information", "info"],
]);

function numericLevel(level: number): AppLogLevel {
    if (level >= 50) return "error";
    if (level >= 40) return "warning";
    if (level <= 20) return "debug";
    return "info";
}

function statusLevel(status: number): AppLogLevel | undefined {
    if (!Number.isFinite(status)) return undefined;
    if (status >= 500) return "error";
    if (status >= 400) return "warning";
    if (status >= 200 && status < 300) return "success";
    return undefined;
}

function isLogRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function structuredLevel(message: string): AppLogLevel | undefined {
    const jsonStart = message.indexOf("{");
    if (jsonStart < 0) return undefined;
    try {
        const value: unknown = JSON.parse(message.slice(jsonStart));
        if (!isLogRecord(value)) return undefined;
        const level = value.level ?? value.severity ?? value.logLevel;
        if (typeof level === "number") return numericLevel(level);
        const alias = typeof level === "string" ? levelAliases.get(level.toLowerCase()) : undefined;
        if (alias) return alias;
        const status = value.statusCode ?? value.status ?? value.code;
        return statusLevel(Number(status));
    } catch {
        return undefined;
    }
}

const SUCCESS_WORDS = new RegExp(
    [
        String.raw`(?<![^\s[(:])(?:success|ok|done)(?![^\s\]):])`,
        String.raw`\b(?:successfully|completed|ready|healthy)\b`,
        String.raw`\b(?:listening|running)\s+(?:on|at)`,
        String.raw`\b(?:re)?(?:connected|established)\s+(?:to|on|with)`,
        "[✓✅]",
    ].join("|"),
    "g",
);

/** "not", "isn't" or "cannot" with up to two words after it, as in "not yet fully ready"; "no" only right before. */
const NEGATED_BEFORE =
    /(?:\bno[\s-]+(?:longer\s+)?|(?:\b(?:not|never|cannot)|n['’]t)[\s-]+(?:(?!and\b|but\b)\w+\s+){0,2})$/;
const NEGATED_AFTER = /^["']?\s*[:=]\s*false\b/;
/** More than a negation and its two words take, and a bound on what a long line costs. */
const NEGATION_REACH = 48;

/** A line can hold both, as in "not connected to redis, running on :3000", so each success word answers for itself. */
function saysSuccess(line: string) {
    for (const { 0: word, index } of line.matchAll(SUCCESS_WORDS)) {
        const end = index + word.length;
        if (
            !NEGATED_BEFORE.test(line.slice(Math.max(0, index - NEGATION_REACH), index)) &&
            !NEGATED_AFTER.test(line.slice(end, end + NEGATION_REACH))
        )
            return true;
    }
    return false;
}

/** Why a stream ended, such as "not connected to Fastploy", says nothing about the App, so that line is plain info. */
export function classifyAppLog(message: string): AppLogLevel {
    if (message.startsWith(LOGS_STOPPED)) return "info";
    const structured = structuredLevel(message);
    if (structured) return structured;

    const normalized = stripAnsi(message).toLowerCase();
    if (
        /(?:^|[\s[(:])(?:fatal|error|err)(?:[\s\]):]|$)/i.test(normalized) ||
        /\b(?:exception|failed|failure|crash|critical|panic|uncaught|unhandled)\b/i.test(normalized) ||
        // A container that stops with a non-zero code failed, whatever else the line says.
        /\bexit(?:ed with)? code [1-9]/i.test(normalized) ||
        /^\s*at\s+.+:\d+(?::\d+)?/i.test(normalized)
    )
        return "error";
    if (
        /(?:^|[\s[(:])warn(?:ing)?(?:[\s\]):]|$)/i.test(normalized) ||
        /\b(?:deprecated|obsolete|caution|unstable|experimental)\b/i.test(normalized) ||
        /\bkeeps restarting\b/i.test(normalized) ||
        normalized.includes("⚠")
    )
        return "warning";
    if (saysSuccess(normalized)) return "success";
    if (
        /(?:^|[\s[(:])(?:debug|trace|verbose)(?:[\s\]):]|$)/i.test(normalized) ||
        /\[(?:debug|trace)\]/i.test(normalized)
    )
        return "debug";
    return "info";
}

const MESSAGE_KEYS = ["msg", "message", "event", "error"];
const NOISE_KEYS = new Set(["level", "severity", "logLevel", "ts", "time", "timestamp", "@timestamp", "logger"]);

/**
 * Structured logs read as JSON on one line, which hides the sentence a person is looking for.
 * The message comes first, then whatever else the line carried, as `key=value` pairs.
 */
function readableLogMessage(message: string): string {
    const start = message.indexOf("{");
    if (start < 0 || !message.trimEnd().endsWith("}")) return message;
    let value: unknown;
    try {
        value = JSON.parse(message.slice(start));
    } catch {
        return message;
    }
    if (!isLogRecord(value)) return message;
    const key = MESSAGE_KEYS.find((name) => typeof value[name] === "string" && value[name]);
    if (!key) return message;
    const prefix = message.slice(0, start);
    const details = Object.entries(value)
        .filter(([name, field]) => name !== key && !NOISE_KEYS.has(name) && field !== null && field !== "")
        .map(([name, field]) => `${name}=${typeof field === "object" ? JSON.stringify(field) : String(field)}`);
    return `${prefix}${String(value[key])}${details.length ? ` ${details.join(" ")}` : ""}`;
}

/** Progress output redraws one line with carriage returns; show what a terminal would: the last redraw. */
function lastRedraw(text: string) {
    if (!text.includes("\r")) return text;
    return text.split("\r").findLast((part) => part.trim()) ?? "";
}

function parseAppLogLine(rawLine: string, id: string): ParsedAppLogLine | null {
    const line = rawLine.replace(/\r$/, "");
    if (!line) return null;
    // A Replica's log prefixes `<time> `; Fastploy's own deployment lines `[<time>]: `.
    const timestampMatch = line.match(
        /^\[?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))(?:\]:)?\s([\s\S]*)$/,
    );
    const rawTimestamp = timestampMatch?.[1] ?? null;
    const parsedTimestamp = rawTimestamp ? new Date(rawTimestamp) : null;
    const timestamp = parsedTimestamp && !Number.isNaN(parsedTimestamp.getTime()) ? parsedTimestamp : null;
    const raw = stripAnsi(lastRedraw(timestampMatch?.[2] ?? line));
    return { id, timestamp, rawTimestamp, message: readableLogMessage(raw), level: classifyAppLog(raw) };
}

/**
 * Reads a log as it streams in and parses each line once. Ids count lines from the start of the
 * stream, so a line keeps its id, and its rendered row, while older lines drop off the front.
 */
export class AppLogParser {
    private nextId = 0;
    private partial = "";

    /** The chunk's complete lines; a line still waiting for its newline stays for the next chunk. */
    push(chunk: string): ParsedAppLogLine[] {
        const parts = (this.partial + chunk).split("\n");
        this.partial = parts.pop() ?? "";
        return parts.flatMap((part) => parseAppLogLine(part, String(this.nextId++)) ?? []);
    }

    /** The line still waiting for its newline, under the id it keeps once it ends. */
    tail(): ParsedAppLogLine | undefined {
        return parseAppLogLine(this.partial, String(this.nextId)) ?? undefined;
    }
}

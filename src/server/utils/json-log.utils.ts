import { createInterface } from "node:readline";
import { formatWithOptions } from "node:util";
import { currentLogContext } from "./log-context.utils";

type Level = "debug" | "info" | "warn" | "error";
type Write = (line: string) => unknown;

const LEVELS: [method: "debug" | "log" | "info" | "warn" | "error", level: Level][] = [
    ["debug", "debug"],
    ["log", "info"],
    ["info", "info"],
    ["warn", "warn"],
    ["error", "error"],
];

/**
 * The message as `console` would print it (an error with its stack), with the request, Organization, Compute and job
 * where known.
 */
export function jsonLogLine(level: Level, role: string, args: unknown[], now = new Date()): string {
    return JSON.stringify({
        time: now.toISOString(),
        level,
        role,
        msg: formatWithOptions({ colors: false, breakLength: Number.POSITIVE_INFINITY }, ...args),
        ...currentLogContext(),
    });
}

/** So production's log collector reads each as a record. Errors and warnings go to stderr, the rest to stdout. */
export function logAsJson(
    role: string,
    out: Write = (line) => process.stdout.write(`${line}\n`),
    err: Write = (line) => process.stderr.write(`${line}\n`),
) {
    for (const [method, level] of LEVELS) {
        const write = level === "warn" || level === "error" ? err : out;
        console[method] = (...args: unknown[]) => {
            write(jsonLogLine(level, role, args));
        };
    }
    // Node prints its own warnings, such as a deprecation, as text unless they go through the console too.
    process.removeAllListeners("warning");
    process.on("warning", (warning) => console.warn(`(${warning.name}) ${warning.message}`));
    // A crash still ends the process; its record comes first, then Node's own text.
    process.on("uncaughtExceptionMonitor", (error, origin) => console.error(`[Process] ${origin}; exiting.`, error));
}

/** `slog`'s level: `2026/11/25 07:25:23 INFO msg`, its default, or `level=INFO`, its text handler's. */
const CHILD_LEVEL =
    /^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d (DEBUG|INFO|WARN|ERROR) |\blevel=(DEBUG|INFO|WARN|ERROR)\b|^(panic|fatal error):/;
const CHILD_METHODS: Record<string, "debug" | "log" | "warn" | "error"> = {
    DEBUG: "debug",
    INFO: "log",
    WARN: "warn",
    ERROR: "error",
};

/** Such as the Agent gateway's `slog` text, so it comes out as JSON too, at the level the line names. */
export function relayChildLines(stream: NodeJS.ReadableStream, source: string) {
    createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (line) => {
        const match = CHILD_LEVEL.exec(line);
        const method = match?.[3] ? "error" : (CHILD_METHODS[match?.[1] ?? match?.[2] ?? "INFO"] ?? "log");
        console[method](`[${source}] ${line}`);
    });
}

/**
 * On a pipe, such as a container's log, Node writes asynchronously, and `process.exit` alone cuts a long record off
 * mid-line.
 */
export async function exitAfterLogs(
    code: number,
    streams: NodeJS.WritableStream[] = [process.stdout, process.stderr],
    exit: (code: number) => unknown = process.exit,
) {
    await Promise.all(streams.map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))));
    exit(code);
}

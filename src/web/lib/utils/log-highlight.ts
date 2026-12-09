/**
 * Splits one log message into coloured tokens. Pure, so every log surface highlights the same way
 * and the rules can be tested without rendering.
 *
 * Order matters: earlier alternatives win, so a URL is never split into a number and a path, and a
 * quoted string keeps the numbers inside it.
 */
export type LogTokenKind =
    | "url"
    | "string"
    | "time"
    | "error"
    | "warning"
    | "info"
    | "muted"
    | "step"
    | "tag"
    | "success"
    | "number";

type LogToken = { text: string; kind?: LogTokenKind };

const PATTERN = new RegExp(
    [
        String.raw`(?<url>https?:\/\/[^\s"'<>)\]]+)`,
        String.raw`(?<string>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')`,
        String.raw`(?<time>\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?|\d{1,2}\/\d{1,2}\/\d{2,4},?\s\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?)`,
        String.raw`(?<error>\b(?:FATAL|ERROR|ERR|PANIC)\b|[✗✘❌])`,
        String.raw`(?<warning>\bWARN(?:ING)?\b|⚠)`,
        String.raw`(?<info>\b(?:INFO|LOG|NOTICE)\b)`,
        String.raw`(?<muted>\b(?:DEBUG|VERBOSE|TRACE|null|undefined|NaN)\b)`,
        String.raw`(?<step>^#\d+\b)`,
        String.raw`(?<success>[✓✔✅]|\b(?:DONE|CACHED|SUCCESS|true)\b)`,
        String.raw`(?<tag>\[[^\]\s][^\]]{0,40}\])`,
        String.raw`(?<number>\b\d+(?:\.\d+)?(?:ms|s|m|h|KB|MB|GB|kB|B|%)?\b)`,
    ].join("|"),
    "g",
);

const KINDS: LogTokenKind[] = [
    "url",
    "string",
    "time",
    "error",
    "warning",
    "info",
    "muted",
    "step",
    "success",
    "tag",
    "number",
];

export function tokenizeLogMessage(message: string): LogToken[] {
    const tokens: LogToken[] = [];
    let cursor = 0;
    for (const match of message.matchAll(PATTERN)) {
        const start = match.index ?? 0;
        if (start > cursor) tokens.push({ text: message.slice(cursor, start) });
        const kind = KINDS.find((name) => match.groups?.[name] !== undefined);
        tokens.push({ text: match[0], kind });
        cursor = start + match[0].length;
    }
    if (cursor < message.length) tokens.push({ text: message.slice(cursor) });
    return tokens;
}

import { memo, useMemo } from "react";
import { type DateFormat, dateParts } from "@/shared/format/date";
import type { AppLogLevel, ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import { technicalDetailsOf } from "@/shared/utils/technical-details.utils";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { type LogTokenKind, tokenizeLogMessage } from "@/web/lib/utils/log-highlight";
import { cn } from "@/web/lib/utils/utils";
import { TechnicalDetails } from "./technical-details";

/**
 * The one way a log line looks in Fastploy — App logs, fullscreen logs, deployment and build logs,
 * and the activity panel all render through here. A coloured rail and level tag say how serious
 * the line is before it is read; token colours make timestamps, strings, numbers and URLs scan.
 */
const LOG_LEVEL_STYLES: Record<AppLogLevel, { label: string; rail: string; tag: string; row: string }> = {
    error: {
        label: "error",
        rail: "bg-danger",
        tag: "bg-danger/15 text-danger",
        row: "bg-danger/5 hover:bg-danger/10",
    },
    warning: {
        label: "warn",
        rail: "bg-warning",
        tag: "bg-warning/15 text-warning",
        row: "bg-warning/5 hover:bg-warning/10",
    },
    success: {
        label: "success",
        rail: "bg-success",
        tag: "bg-success/15 text-success",
        row: "hover:bg-success/5",
    },
    info: {
        label: "info",
        rail: "bg-info/60",
        tag: "bg-info/10 text-info",
        row: "hover:bg-surface-hover/60",
    },
    debug: {
        label: "debug",
        rail: "bg-muted-foreground/50",
        tag: "bg-surface-active text-muted-foreground",
        row: "hover:bg-surface-hover/60",
    },
};

const TOKEN_CLASSES: Record<LogTokenKind, string> = {
    url: "text-info underline decoration-info/40 underline-offset-2",
    string: "text-success",
    time: "text-muted-foreground",
    error: "text-danger",
    warning: "text-warning",
    info: "text-info",
    muted: "text-muted-foreground",
    step: "text-info",
    success: "text-success",
    tag: "text-warning/90",
    number: "text-warning/90",
};

/** 24-hour time in the zone times show in; the date only when the line isn't from today there. */
function formatLogTime(timestamp: Date, timeZone: string) {
    const parts = dateParts(timestamp, timeZone);
    const today = dateParts(Date.now(), timeZone);
    if (!parts) return "";
    const time = `${parts.hour}:${parts.minute}:${parts.second}`;
    const sameDay = parts.day === today?.day && parts.month === today.month && parts.year === today.year;
    return sameDay ? time : `${parts.day} ${parts.month} ${time}`;
}

const LogMessage = memo(function LogMessage({ message }: { message: string }) {
    return (
        <>
            {tokenizeLogMessage(message).map((token, index) =>
                token.kind ? (
                    // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one immutable string, never reordered.
                    <span key={index} className={TOKEN_CLASSES[token.kind]}>
                        {token.text}
                    </span>
                ) : (
                    token.text
                ),
            )}
        </>
    );
});

const LogLine = memo(function LogLine({
    line,
    dates,
}: {
    line: ParsedAppLogLine;
    /** Undefined when the log hides timestamps. */
    dates: DateFormat | undefined;
}) {
    const style = LOG_LEVEL_STYLES[line.level];
    const technical = technicalDetailsOf(line.message);
    // Off-screen rows skip layout and paint; a long log then costs what its visible rows cost.
    return (
        <div
            className={cn(
                "flex items-start gap-3 rounded-sm py-1 pr-2 [contain-intrinsic-size:auto_25px] [content-visibility:auto]",
                style.row,
            )}
        >
            <span aria-hidden="true" className={cn("w-0.5 shrink-0 self-stretch rounded-full", style.rail)} />
            {dates && (
                <span
                    className="w-[112px] shrink-0 select-none tabular-nums text-muted-foreground"
                    title={dates.formatDateTime(line.timestamp, true) || undefined}
                >
                    {line.timestamp ? formatLogTime(line.timestamp, dates.timeZone) : "—"}
                </span>
            )}
            <span
                className={cn(
                    "mt-px inline-flex h-[18px] w-[60px] shrink-0 select-none items-center justify-center rounded-sm text-label-12",
                    style.tag,
                )}
            >
                {style.label}
            </span>
            {/* Long lines wrap, so the end of an error, which usually says why, is never off-screen. */}
            <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere text-foreground">
                {technical === undefined ? (
                    <LogMessage message={line.message} />
                ) : (
                    <TechnicalDetails>{technical}</TechnicalDetails>
                )}
            </span>
        </div>
    );
});

/** Lines of a log. Timestamped lines with no message are dropped: they carry nothing to read. */
export function LogLines({
    lines,
    showTimestamps = true,
    placeholder,
}: {
    lines: ParsedAppLogLine[];
    showTimestamps?: boolean;
    placeholder: string;
}) {
    const dates = useDateFormat();
    const visible = useMemo(() => lines.filter((line) => line.message.trim() !== ""), [lines]);
    if (visible.length === 0) {
        return <div className="flex h-full items-center justify-center text-muted-foreground">{placeholder}</div>;
    }
    return (
        <>
            {visible.map((line) => (
                <LogLine key={line.id} line={line} dates={showTimestamps ? dates : undefined} />
            ))}
        </>
    );
}

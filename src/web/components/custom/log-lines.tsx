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

/**
 * The redesign's log (design-pages.css `.logs`) colours fewer kinds: commands and steps, strings, numbers. The rest
 * take the line's own colour, which says how serious it is.
 */
const GRID_TOKEN_CLASSES: Partial<Record<LogTokenKind, string>> = {
    url: "k",
    step: "k",
    string: "s",
    number: "n",
    time: "ts",
};

const LogMessage = memo(function LogMessage({
    message,
    classes = TOKEN_CLASSES,
}: {
    message: string;
    classes?: Partial<Record<LogTokenKind, string>>;
}) {
    return (
        <>
            {tokenizeLogMessage(message).map((token, index) =>
                token.kind && classes[token.kind] ? (
                    // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one immutable string, never reordered.
                    <span key={index} className={classes[token.kind]}>
                        {token.text}
                    </span>
                ) : (
                    token.text
                ),
            )}
        </>
    );
});

/** A line of a log; `source` names the Replica it came from when one log holds several. */
type LogLineModel = ParsedAppLogLine & { source?: { name: string; detail?: string } };

const LogLine = memo(function LogLine({
    line,
    dates,
}: {
    line: LogLineModel;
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
            {/* A narrow log, as on a phone, reads the time and level above the line, which keeps the width. */}
            <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-1 @md:flex-nowrap">
                {dates && (
                    <span
                        className="w-[15ch] shrink-0 select-none whitespace-nowrap tabular-nums text-muted-foreground"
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
                {line.source && (
                    <span
                        className="shrink-0 select-none whitespace-nowrap text-muted-foreground"
                        title={line.source.detail ? `${line.source.name} · ${line.source.detail}` : undefined}
                    >
                        {line.source.name}
                    </span>
                )}
                {/* Long lines wrap, so the end of an error, which usually says why, is never off-screen. */}
                <span className="min-w-0 basis-full whitespace-pre-wrap wrap-anywhere text-foreground @md:flex-1">
                    {technical === undefined ? (
                        <LogMessage message={line.message} />
                    ) : (
                        <TechnicalDetails>{technical}</TechnicalDetails>
                    )}
                </span>
            </div>
        </div>
    );
});

/** The lines with something to read: a timestamped line with no message carries nothing. */
function useVisibleLines(lines: LogLineModel[]) {
    return useMemo(() => lines.filter((line) => line.message.trim() !== ""), [lines]);
}

/** Lines of a log. Timestamped lines with no message are dropped: they carry nothing to read. */
export function LogLines({
    lines,
    showTimestamps = true,
    placeholder,
}: {
    lines: LogLineModel[];
    showTimestamps?: boolean;
    placeholder: string;
}) {
    const dates = useDateFormat();
    const visible = useVisibleLines(lines);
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

/** The level of a line as the redesign's log marks it: its dot, and a tint for an error. */
const GRID_LEVEL: Record<AppLogLevel, string> = {
    error: "err",
    warning: "warn",
    success: "ok",
    info: "",
    debug: "dim",
};

/** The level a screen reader hears ahead of a line, which sees no dot or tint; an ordinary line says none. */
const GRID_LEVEL_WORD: Record<AppLogLevel, string> = {
    error: "Error: ",
    warning: "Warning: ",
    success: "Success: ",
    info: "",
    debug: "Debug: ",
};

const LogGridLine = memo(function LogGridLine({ line, dates }: { line: LogLineModel; dates: DateFormat }) {
    const technical = technicalDetailsOf(line.message);
    const parts = line.timestamp ? dateParts(line.timestamp, dates.timeZone) : undefined;
    return (
        <div className={cn("log", GRID_LEVEL[line.level])}>
            <span className="ts" title={dates.formatDateTime(line.timestamp, true) || undefined}>
                {parts ? `${parts.hour}:${parts.minute}:${parts.second}` : ""}
            </span>
            <span className="lv" aria-hidden="true" />
            <span className="msg">
                {GRID_LEVEL_WORD[line.level] && (
                    <span className="sr-only select-none">{GRID_LEVEL_WORD[line.level]}</span>
                )}
                {technical === undefined ? (
                    <LogMessage message={line.message} classes={GRID_TOKEN_CLASSES} />
                ) : (
                    <TechnicalDetails>{technical}</TechnicalDetails>
                )}
            </span>
        </div>
    );
});

/**
 * Lines of one Deployment's log on its page, as the redesign draws them: the time of day (the full date on hover), a
 * level mark and the line. Timestamped lines with no message are dropped, as `LogLines` drops them.
 */
export function LogGridLines({ lines, placeholder }: { lines: LogLineModel[]; placeholder: string }) {
    const dates = useDateFormat();
    const visible = useVisibleLines(lines);
    if (visible.length === 0)
        return (
            <div className="log dim">
                <span className="ts" />
                <span className="lv" aria-hidden="true" />
                <span className="msg">{placeholder}</span>
            </div>
        );
    return (
        <>
            {visible.map((line) => (
                <LogGridLine key={line.id} line={line} dates={dates} />
            ))}
        </>
    );
}

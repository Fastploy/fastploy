import { AppLogParser, type ParsedAppLogLine } from "@/shared/utils/app-log.utils";

/** A hidden tab runs no animation frames; past this much unread text it parses at once instead. */
const MAX_QUEUED_CHARS = 1_000_000;

/**
 * Streamed log text as parsed lines, handed over at most once per animation frame, so a busy stream
 * renders once a frame instead of once a message.
 */
export function logLineFeed(deliver: (lines: ParsedAppLogLine[], tail: ParsedAppLogLine | undefined) => void) {
    const parser = new AppLogParser();
    let queued = "";
    let frame = 0;
    const flush = () => {
        cancelAnimationFrame(frame);
        frame = 0;
        const text = queued;
        queued = "";
        deliver(parser.push(text), parser.tail());
    };
    return {
        push(text: string) {
            queued += text;
            if (queued.length > MAX_QUEUED_CHARS) flush();
            else frame ||= requestAnimationFrame(flush);
        },
        stop() {
            cancelAnimationFrame(frame);
            frame = 0;
            queued = "";
        },
    };
}

/** Appends lines and keeps only the newest, so a long stream never grows without bound. */
export function appendBounded<T>(current: T[], incoming: T[], limit: number) {
    if (incoming.length === 0) return current;
    const combined = current.concat(incoming);
    return combined.length > limit ? combined.slice(-limit) : combined;
}

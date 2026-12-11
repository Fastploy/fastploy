import { RUN_OUTPUT_LINES } from "@/shared/model/app-job.model";
import { AppLogParser, type ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import { ReplicaLogCursor } from "@/shared/utils/replica-log-cursor";
import { appendBounded } from "@/web/lib/utils/log-line-feed";

const printed = (lines: ParsedAppLogLine[]) => lines.filter(({ message }) => message.trim() !== "");

/** What of `end`, the last lines of a log, comes after `shown`, which stops somewhere inside it. */
function linesAfter(shown: ParsedAppLogLine[], end: ParsedAppLogLine[]) {
    for (let overlap = Math.min(shown.length, end.length); overlap > 0; overlap--) {
        const start = shown.length - overlap;
        if (end.slice(0, overlap).every(({ message }, index) => message === shown[start + index]?.message))
            return end.slice(overlap);
    }
    return end;
}

/**
 * One run's log, read in parts: live from its Server, then on from there in the end Fastploy kept, so no line is lost
 * or shown twice where one takes over from the other.
 */
export class RunLog {
    private readonly cursor = new ReplicaLogCursor();
    private readonly parser = new AppLogParser();
    private lines: ParsedAppLogLine[] = [];

    /** From when the next part has to start; undefined for the whole log. */
    since() {
        return this.cursor.resume();
    }

    /** A part holds whole lines, though the last one may lack its newline. Returns the log so far. */
    add(part: string) {
        const text = part === "" || part.endsWith("\n") ? part : `${part}\n`;
        const timed = /^\d{4}-\d{2}-\d{2}T/.test(text);
        const lines = this.parser.push(timed ? this.cursor.append(text) : text);
        // When the Server could not be read at the run's end, Fastploy keeps the few lines its result carried, untimed.
        const fresh = timed ? lines : linesAfter(printed(this.lines), printed(lines));
        this.lines = appendBounded(this.lines, fresh, RUN_OUTPUT_LINES);
        return this.lines;
    }
}

import { HeldBytes } from "../utils/limited-body.utils";

const NEWLINE = 0x0a;

/** The last `limit` bytes of a log that may never end, as whole lines, in at most twice that much memory. */
export class LogEnd {
    private older: HeldBytes;
    private newer: HeldBytes;
    private added = 0;

    constructor(private readonly limit: number) {
        this.older = new HeldBytes(limit);
        this.newer = new HeldBytes(limit);
    }

    add(line: string) {
        const bytes = Buffer.from(`${line}\n`).subarray(-this.limit);
        this.added += bytes.byteLength;
        if (this.newer.add(bytes)) return;
        [this.older, this.newer] = [this.newer, this.older];
        this.newer.take();
        this.newer.add(bytes);
    }

    /** The lines kept, and how many bytes before them were let go. */
    take(): { text: string; leftOut: number } {
        const kept = Buffer.concat([this.older.take(), this.newer.take()]);
        const start = kept.byteLength > this.limit ? kept.indexOf(NEWLINE, kept.byteLength - this.limit - 1) + 1 : 0;
        const end = kept.subarray(start);
        return { text: end.toString("utf8"), leftOut: this.added - end.byteLength };
    }
}

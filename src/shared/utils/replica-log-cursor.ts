/**
 * Where a reader of one container's log stands, by the times the Agent puts on its lines (RFC 3339): a read resumed
 * from `resume()` gets the boundary again, and `append` drops what was printed already. Equal times can hold distinct
 * repeated lines, so the cursor counts them. A line older than the last one printed never prints, which keeps the end
 * of a run printed once when a restart's read sends it again.
 */
export class ReplicaLogCursor {
    private timestamp: string | undefined;
    private count = 0;
    private skip = 0;
    private pending = "";

    resume() {
        this.pending = "";
        this.skip = this.count;
        // Replay the boundary second because intermediaries can reduce timestamp precision.
        return this.timestamp?.replace(/\.\d+Z$/, "Z");
    }

    append(chunk: string) {
        const lines = (this.pending + chunk).split("\n");
        this.pending = lines.pop() ?? "";
        return lines
            .filter((line) => this.accept(line))
            .map((line) => `${line}\n`)
            .join("");
    }

    private accept(line: string) {
        const timestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z /.exec(line);
        if (!timestamp) return true;
        const value = `${timestamp[1]}.${(timestamp[2] ?? "").padEnd(9, "0")}Z`;
        if (this.timestamp && value < this.timestamp) return false;
        if (value === this.timestamp && this.skip > 0) {
            this.skip--;
            return false;
        }
        this.count = value === this.timestamp ? this.count + 1 : 1;
        this.timestamp = value;
        this.skip = 0;
        return true;
    }
}

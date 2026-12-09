/** About a megabyte of gzip. */
const MAX_RECORDED_CHARACTERS = 5 * 1024 * 1024;

/** Only output is recorded, never keystrokes, so a password typed at a hidden prompt stays out of it. */
export class TerminalRecording {
    private readonly started = Date.now();
    private readonly decoder = new TextDecoder();
    private readonly events: string[] = [];
    private characters = 0;
    private truncated = false;
    private size: { cols: number; rows: number } | undefined;

    add(chunk: Uint8Array) {
        if (this.truncated) return;
        // A UTF-8 character can span two chunks; the streaming decoder holds its first bytes.
        const text = this.decoder.decode(chunk, { stream: true });
        if (text === "") return;
        if (this.characters + text.length > MAX_RECORDED_CHARACTERS) {
            this.truncated = true;
            return;
        }
        this.characters += text.length;
        this.events.push(JSON.stringify([this.elapsed(), "o", text]));
    }

    resize(cols: number, rows: number) {
        if (!this.size) {
            this.size = { cols, rows };
            return;
        }
        this.events.push(JSON.stringify([this.elapsed(), "r", `${cols}x${rows}`]));
    }

    result() {
        const header = JSON.stringify({
            version: 2,
            width: this.size?.cols ?? 80,
            height: this.size?.rows ?? 24,
            timestamp: Math.floor(this.started / 1000),
            env: { TERM: "xterm-256color" },
        });
        return { text: `${[header, ...this.events].join("\n")}\n`, truncated: this.truncated };
    }

    private elapsed() {
        return Math.round((Date.now() - this.started) / 10) / 100;
    }
}

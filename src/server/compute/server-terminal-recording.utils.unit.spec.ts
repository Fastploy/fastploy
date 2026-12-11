import { TerminalRecording } from "./server-terminal-recording.utils";

const encode = (text: string) => new TextEncoder().encode(text);
const lines = (text: string) =>
    text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));

describe("TerminalRecording", () => {
    beforeEach(() => vi.useFakeTimers({ now: new Date("2026-09-25T12:00:00Z"), toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());

    it("records output with its time, the first size as its own, and later sizes as resize events", () => {
        const recording = new TerminalRecording();
        recording.resize(120, 40);
        recording.add(encode("root@server:~# "));
        vi.setSystemTime(new Date("2026-09-25T12:00:01.5Z"));
        recording.resize(100, 30);
        recording.add(encode("ls\r\n"));

        const { text, truncated } = recording.result();
        const [header, ...events] = lines(text);
        expect(header).toEqual({
            version: 2,
            width: 120,
            height: 40,
            timestamp: 1790337600,
            env: { TERM: "xterm-256color" },
        });
        expect(events).toEqual([
            [0, "o", "root@server:~# "],
            [1.5, "r", "100x30"],
            [1.5, "o", "ls\r\n"],
        ]);
        expect(truncated).toBe(false);
    });

    it("keeps a character split across two chunks whole", () => {
        const recording = new TerminalRecording();
        const bytes = encode("é");
        recording.add(bytes.subarray(0, 1));
        recording.add(bytes.subarray(1));

        const [header, ...events] = lines(recording.result().text);
        expect(header).toMatchObject({ width: 80, height: 24 });
        expect(events).toEqual([[0, "o", "é"]]);
    });

    it("stops at five million characters and says it was cut", () => {
        const recording = new TerminalRecording();
        const megabyte = encode("x".repeat(1024 * 1024));
        for (let i = 0; i < 6; i++) recording.add(megabyte);

        const { text, truncated } = recording.result();
        expect(truncated).toBe(true);
        expect(lines(text)).toHaveLength(5);
    });

    it("stops at the limit for endless resizes too", () => {
        const recording = new TerminalRecording();
        for (let i = 0; i < 400_000; i++) recording.resize(80 + (i % 2), 24);

        const { text, truncated } = recording.result();
        expect(truncated).toBe(true);
        expect(text.length).toBeLessThan(6 * 1024 * 1024);
    });
});

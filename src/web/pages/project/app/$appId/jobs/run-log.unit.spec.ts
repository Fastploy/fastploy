import { RunLog } from "./run-log";

const at = (second: number, text: string) => `2026-10-20T03:00:${String(second).padStart(2, "0")}Z ${text}\n`;
const messages = (log: { message: string }[]) => log.map(({ message }) => message);
/** What the API answers to a read since a time. */
const from = (log: string, since: string | undefined) =>
    log
        .split("\n")
        .filter((line) => line && (!since || line.slice(0, 20) >= since))
        .map((line) => `${line}\n`)
        .join("");

it("goes on from the live log into the kept one without losing or repeating a line", () => {
    const log = new RunLog();
    const live = at(1, "same") + at(1, "same") + at(2, "two");
    log.add(from(live, log.since()));
    const more = live + at(2, "two") + at(3, "three");
    expect(messages(log.add(from(more, log.since())))).toEqual(["same", "same", "two", "two", "three"]);
    // Nothing new.
    expect(log.add(from(more, log.since()))).toHaveLength(5);

    // The last line came as the command exited, without a newline.
    const kept = (more + at(3, "three") + at(4, "done")).trimEnd();
    expect(messages(log.add(from(kept, log.since()).trimEnd()))).toEqual([
        "same",
        "same",
        "two",
        "two",
        "three",
        "three",
        "done",
    ]);
    const lines = log.add("");
    expect(new Set(lines.map(({ id }) => id)).size).toBe(lines.length);
});

it("keeps what it showed of a long log when Fastploy kept only its end", () => {
    const log = new RunLog();
    const lines = Array.from({ length: 50 }, (_, index) => at(index, `line ${index}`));
    log.add(lines.slice(0, 40).join(""));
    const shown = messages(log.add(from(lines.slice(30).join(""), log.since())));
    expect(shown).toEqual(lines.map((_, index) => `line ${index}`));
});

it("adds only what is new of an end kept without times, as when the Server could not be read", () => {
    const log = new RunLog();
    log.add(at(1, "one") + at(2, "two") + at(3, "two"));
    expect(messages(log.add("two\ntwo\n\nthree"))).toEqual(["one", "two", "two", "three"]);

    const missed = new RunLog();
    missed.add(at(1, "one"));
    expect(messages(missed.add("eight\nnine\n"))).toEqual(["one", "eight", "nine"]);
    expect(messages(new RunLog().add("only"))).toEqual(["only"]);
});

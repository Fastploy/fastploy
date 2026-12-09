// @vitest-environment jsdom

import { appendBounded, logLineFeed } from "./log-line-feed";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("hands over everything that arrived within a frame at once", () => {
    const deliver = vi.fn();
    const feed = logLineFeed(deliver);
    feed.push("one\n");
    feed.push("two\nthr");
    expect(deliver).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(deliver).toHaveBeenCalledTimes(1);
    const [lines, tail] = deliver.mock.calls[0];
    expect(lines.map(({ id, message }: { id: string; message: string }) => [id, message])).toEqual([
        ["0", "one"],
        ["1", "two"],
    ]);
    expect(tail).toMatchObject({ id: "2", message: "thr" });
});

it("parses a pile of unread text at once and drops what is queued when stopped", () => {
    const deliver = vi.fn();
    const feed = logLineFeed(deliver);
    feed.push(`${"x".repeat(1_000_000)}\n`);
    expect(deliver).toHaveBeenCalledTimes(1);
    feed.push("late\n");
    feed.stop();
    vi.advanceTimersByTime(100);
    expect(deliver).toHaveBeenCalledTimes(1);
});

it("keeps only the newest lines and the same array when nothing arrives", () => {
    const current = [1, 2];
    expect(appendBounded(current, [], 2)).toBe(current);
    expect(appendBounded(current, [3], 2)).toEqual([2, 3]);
    expect(appendBounded(current, [3], 5)).toEqual([1, 2, 3]);
});

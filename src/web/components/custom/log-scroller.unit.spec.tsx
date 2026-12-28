import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LogScroller } from "./log-scroller";

/** Reports a change of size to every observer still watching, as the browser does after a layout. */
let resized: Set<() => void>;
beforeEach(() => {
    resized = new Set();
    vi.stubGlobal(
        "ResizeObserver",
        class {
            private readonly report: () => void;
            constructor(report: () => void) {
                this.report = report;
            }
            observe() {
                resized.add(this.report);
            }
            unobserve() {}
            disconnect() {
                resized.delete(this.report);
            }
        },
    );
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

/** A log seen through a 200 px window, whose content grows as its rows are drawn. */
function renderLog(follow = true) {
    const view = (newest: number) => (
        <LogScroller label="Log" newest={newest} follow={follow}>
            line {newest}
        </LogScroller>
    );
    const rendered = render(view(1));
    const log = screen.getByRole("log", { name: "Log" });
    let height = 1_000;
    let top = 0;
    Object.defineProperties(log, {
        clientHeight: { value: 200 },
        scrollHeight: { get: () => height },
        // A browser keeps the scroll within the content; jsdom takes any value.
        scrollTop: { get: () => top, set: (next: number) => (top = Math.max(0, Math.min(next, height - 200))) },
    });
    return {
        log,
        line: (newest: number) => rendered.rerender(view(newest)),
        grow: (to: number) => {
            height = to;
            act(() => {
                for (const report of resized) report();
            });
        },
        scrollLate: (to: number) => {
            height = to;
            fireEvent.scroll(log);
        },
        scrollTo: (to: number) => {
            log.scrollTop = to;
            fireEvent.scroll(log);
        },
    };
}

const jump = () => screen.queryByRole("button", { name: "Jump to latest" });

it("stays at the end as long rows are drawn taller than they were counted", () => {
    const { log, line, grow, scrollLate } = renderLog();
    line(2);
    expect(log.scrollTop).toBe(800);
    grow(3_000);
    expect(log.scrollTop).toBe(2_800);
    // The browser reports the scroll late, once the rows have grown again: that is not the reader scrolling up.
    scrollLate(4_000);
    expect(jump()).toBeNull();
});

it("leaves a reader who scrolled up where they are, and Jump to latest follows the log again", () => {
    const { log, line, grow, scrollTo } = renderLog();
    line(2);
    scrollTo(300);
    line(3);
    grow(3_000);
    expect(log.scrollTop).toBe(300);
    fireEvent.click(jump() as HTMLElement);
    expect(log.scrollTop).toBe(2_800);
    expect(document.activeElement).toBe(log);
    expect(jump()).toBeNull();
    grow(3_500);
    expect(log.scrollTop).toBe(3_300);
});

it("does not pull back a reader whose first small scroll up draws a taller row", () => {
    const { log, line, grow, scrollTo } = renderLog();
    line(2);
    scrollTo(790);
    grow(1_100);
    expect(log.scrollTop).toBe(790);
});

it("opens a log that has ended at its top, with nothing to jump to", () => {
    const { log, line, grow, scrollTo } = renderLog(false);
    line(2);
    grow(3_000);
    expect(log.scrollTop).toBe(0);
    scrollTo(100);
    expect(jump()).toBeNull();
});

it("is positioned, so the hidden words of its lines scroll with it instead of making the page taller", () => {
    expect(renderLog().log.className.split(" ")).toContain("relative");
});

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import type { ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import { DeploymentLog } from "./deployment-log";

const download = vi.hoisted(() => vi.fn());
vi.mock("@/web/lib/utils/log-download", () => ({ downloadLogs: download }));

afterEach(() => {
    cleanup();
    download.mockReset();
});

const logLine = (id: number): ParsedAppLogLine => ({
    id: String(id),
    timestamp: null,
    rawTimestamp: null,
    message: `line ${id}`,
    level: "info",
});
const linesTo = (count: number) => Array.from({ length: count }, (_, at) => logLine(at));

function renderLog(props: { lines: ParsedAppLogLine[]; active?: boolean; trimmed?: boolean }) {
    const logRef = createRef<HTMLDivElement>();
    const { wrapper: Api } = createTestApi();
    const view = (next: typeof props) => (
        <DeploymentLog
            title="Build and deploy log"
            lines={next.lines}
            raw={next.lines}
            trimmed={next.trimmed ?? false}
            connection="connected"
            active={next.active ?? true}
            fileName="web-a3f9c21"
            logRef={logRef}
            search=""
            onSearch={() => undefined}
        />
    );
    const rendered = render(view(props), { wrapper: ({ children }: { children: ReactNode }) => <Api>{children}</Api> });
    const log = screen.getByRole("log", { name: "Build and deploy log" });
    // jsdom lays nothing out: a 1,000 px log seen through a 200 px window.
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1_000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
    return { log, rerender: (next: typeof props) => rendered.rerender(view(next)) };
}

describe("a Deployment's log while it runs", () => {
    it("follows each new line, stays where the reader scrolled up to, and follows again once they scroll back down", () => {
        const { log, rerender } = renderLog({ lines: linesTo(2) });
        rerender({ lines: linesTo(3) });
        expect(log.scrollTop).toBe(1_000);

        log.scrollTop = 300;
        fireEvent.scroll(log);
        rerender({ lines: linesTo(4) });
        expect(log.scrollTop).toBe(300);

        log.scrollTop = 800;
        fireEvent.scroll(log);
        rerender({ lines: linesTo(5) });
        expect(log.scrollTop).toBe(1_000);
    });

    it("opens a finished Deployment's log at the top", () => {
        const { log, rerender } = renderLog({ lines: linesTo(2), active: false });
        rerender({ lines: linesTo(3), active: false });
        expect(log.scrollTop).toBe(0);
    });
});

describe("a log longer than the page holds", () => {
    it("says the count and the download cover only its newest lines", () => {
        renderLog({ lines: linesTo(3), trimmed: true });
        expect(screen.getByText("Last 3 lines")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Download the last 5,000 lines" }));
        expect(download).toHaveBeenCalledWith("line 0\nline 1\nline 2", "web-a3f9c21");
        expect(screen.queryByRole("button", { name: "Download full log" })).toBeNull();
    });

    it("offers the full log while it holds every line", () => {
        renderLog({ lines: linesTo(3) });
        expect(screen.getByText("3 lines")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Download full log" })).toBeTruthy();
    });
});

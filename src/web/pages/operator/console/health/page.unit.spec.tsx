vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));

import { consoleHtml } from "@/__tests__/operator-console-test.utils";
import { appContracts } from "@/shared/contracts/app";
import OperatorHealthPage from "./page";

type Worker = { beatAt: Date; gatewayUnreachableSince: Date | null; gatewayDown: boolean } | null;
const beating: Worker = { beatAt: new Date("2020-01-01T00:00:00Z"), gatewayUnreachableSince: null, gatewayDown: false };
const health = (
    latencyMs: number,
    configured: boolean[],
    computeHealth: { status: string; count: number }[],
    worker: Worker = beating,
) => ({
    generatedAt: new Date("2020-01-01T00:00:00Z"),
    database: { status: "HEALTHY", latencyMs },
    config: configured.map((value, index) => ({ key: `KEY_${index}`, configured: value })),
    computeHealth,
    worker,
});

/** What the health read answers next. */
let answer: unknown;
const render = () => consoleHtml(<OperatorHealthPage />, (api) => api.answer(appContracts.getOperatorHealth, answer));
const ready = [{ status: "READY", count: 1 }];
/** The page's answer: its heading's words. */
const heading = (html: string) => new DOMParser().parseFromString(html, "text/html").querySelector("h1")?.textContent;

it("leads with missing configuration and flags slow database latency", async () => {
    answer = health(
        300,
        [true, false],
        [
            { status: "ready", count: 2 },
            { status: "UNREACHABLE", count: 1 },
        ],
    );
    const html = await render();
    expect(heading(html)).toBe("1 required setting missing");
    expect(html).toMatch(/danger-text[^>]*>300 ms</);
    expect(html).toContain("KEY_1");
    expect(html).toContain(">Missing<");
    expect(html).toContain(">Needs attention<");
    expect(html).toContain("Checked 1 Jan 2020, 00:00:00 UTC");
});

it("names the first problem in order: slow database, unready Compute, then slower than usual", async () => {
    answer = health(300, [true], ready);
    expect(heading(await render())).toBe("The database is slow");
    answer = health(20, [true], [{ status: "CONNECTING", count: 1 }, ...ready]);
    expect(heading(await render())).toBe("1 of 2 Compute not connected");
    answer = health(150, [], []);
    const html = await render();
    expect(heading(html)).toBe("The database is slower than usual");
    expect(html).toMatch(/warn-text[^>]*>150 ms</);
});

it("reports a healthy control plane", async () => {
    answer = health(20, [true], ready);
    const html = await render();
    expect(heading(html)).toBe("Everything is healthy");
    expect(html).toMatch(/<span>20 ms</);
    expect(html).toContain(">Configured<");
});

it("says when the worker cannot reach the API's Agent gateway, and so no Compute", async () => {
    const since = new Date("2019-12-31T23:55:00Z");
    answer = health(20, [true], ready, { ...beating, gatewayUnreachableSince: since, gatewayDown: true });
    const html = await render();
    expect(heading(html)).toBe("The worker cannot reach any Compute");
    expect(html).toContain("Unreachable since 31 Dec 2019, 23:55:00 UTC");

    // Briefly, as while the API restarts: noted, not yet the page's answer.
    answer = health(20, [true], ready, { ...beating, gatewayUnreachableSince: since, gatewayDown: false });
    expect(heading(await render())).toBe("Everything is healthy");

    answer = health(20, [true], ready, null);
    expect(await render()).toMatch(/Worker<\/span>.*>Missing</);
});

it("shows the worker's heartbeat and a reachable gateway", async () => {
    answer = health(20, [true], ready);
    const html = await render();
    expect(html).toContain("Worker heartbeat");
    expect(html).toContain(">Reachable<");
});

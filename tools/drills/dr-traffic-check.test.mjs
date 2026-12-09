import { describe, expect, it } from "vitest";
import { verdict } from "./dr-traffic-check.mjs";

const load = (overrides = {}) => ({
    requests: 1000,
    failures: 0,
    reasons: {},
    seconds: 60,
    p50Ms: 20,
    p99Ms: 80,
    maxMs: 300,
    webSockets: { opened: 4, failed: 0, reasons: {}, closed: [] },
    ...overrides,
});
const deploy = { status: "APPLIED", seconds: 20, drained: { r1: "2026-12-07T10:00:00.000Z" } };
const close = (closedAt, lastEchoAt = closedAt) => ({
    replica: "Request served by r1",
    openedAt: "2026-12-07T09:59:00.000Z",
    closedAt,
    lastEchoAt,
    closeStatus: 1001,
});

describe("DR-27's verdict", () => {
    it("passes a run without a failed request whose WebSockets closed once the drain time passed", () => {
        const result = verdict(
            load({ webSockets: { opened: 4, failed: 0, closed: [close("2026-12-07T10:00:04.600Z")] } }),
            [deploy],
        );
        expect(result).toMatchObject({
            ok: true,
            problems: [],
            requests: 1000,
            webSockets: { closedByDrain: 1, closedAfterDrainSeconds: { min: 4.6, max: 4.6 } },
        });
    });

    it("names every problem: failed requests, broken or early WebSockets, and deploys that did not apply", () => {
        const result = verdict(
            load({
                failures: 2,
                webSockets: {
                    opened: 4,
                    failed: 1,
                    closed: [
                        close("2026-12-07T10:00:01.000Z"),
                        close("2026-12-07T10:00:09.000Z", "2026-12-07T10:00:03.000Z"),
                    ],
                },
            }),
            [deploy, { ...deploy, status: "ERROR" }],
        );
        expect(result.ok).toBe(false);
        expect(result.problems).toEqual([
            "2 requests failed",
            "1 WebSockets broke while open",
            "1 deploys did not apply",
            "1 WebSockets closed before the drain time passed",
            "1 WebSockets stopped echoing before their close",
        ]);
    });
});

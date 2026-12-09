import type { AppMetricPoint } from "@/shared/model/metrics.model";
import { deploymentChanges, type FindingLevels, findings, summarize } from "./metrics-summary.utils";

const MB = 1024 ** 2;
const limits = { cpuCores: 0.5, memoryBytes: 512 * MB };
const levels: FindingLevels = {
    cpuPercent: 90,
    memoryPercent: 90,
    serverErrorPercent: 5,
    p95Seconds: 2,
    minRequests: 20,
};

const point = (overrides: Partial<AppMetricPoint> = {}): AppMetricPoint => ({
    at: 0,
    cpuCores: 0.1,
    cpuCoresMax: 0.1,
    memoryBytes: 200 * MB,
    memoryBytesMax: 200 * MB,
    networkInBytesPerSecond: 100,
    networkOutBytesPerSecond: 50,
    replicas: 1,
    restarts: 0,
    volumeUsedBytes: null,
    requestsPerSecond: 1,
    responses2xxPerSecond: 1,
    responses3xxPerSecond: 0,
    responses4xxPerSecond: 0,
    responses5xxPerSecond: 0,
    responseAvgSeconds: 0.05,
    responseP95Seconds: 0.1,
    rateLimitedPerSecond: 0,
    blockedPerSecond: 0,
    ...overrides,
});

describe("summarize", () => {
    it("gives now, average and peak, the peaks per Replica against one Replica's limit", () => {
        const summary = summarize(
            [
                point({ memoryBytes: 200 * MB, memoryBytesMax: 300 * MB }),
                // Two Replicas at 400 MB together use 200 MB each: 39% of the limit, not 78%.
                point({ at: 60_000, replicas: 2, memoryBytes: 400 * MB, memoryBytesMax: 400 * MB, cpuCoresMax: 0.9 }),
            ],
            60,
            60,
            limits,
        );
        expect(summary).toMatchObject({
            points: 2,
            expectedPoints: 60,
            memory: { nowBytes: 400 * MB, avgBytes: 300 * MB, peakBytes: 400 * MB },
            cpu: { nowCores: 0.1, peakCores: 0.9 },
            network: { inAvgBytesPerSecond: 100, outAvgBytesPerSecond: 50 },
            replicas: { now: 2, min: 1, max: 2, minutesWithoutReady: 0 },
            restarts: 0,
            volumeUsedBytes: null,
        });
        expect(summary.memory.peakPercentOfLimit).toBeCloseTo((300 / 512) * 100);
        expect(summary.memory.avgPercentOfLimit).toBeCloseTo(((200 + 200) / 2 / 512) * 100);
        expect(summary.cpu.peakPercentOfLimit).toBeCloseTo(90);
    });

    it("counts requests from the rates, and weighs response times by them", () => {
        const { requests } = summarize(
            [
                point({
                    requestsPerSecond: 3,
                    responses5xxPerSecond: 0.3,
                    responses4xxPerSecond: 0.6,
                    responseP95Seconds: 0.2,
                }),
                point({
                    requestsPerSecond: 1,
                    responses5xxPerSecond: 0,
                    responseP95Seconds: 1,
                    responseAvgSeconds: 0.5,
                }),
                point({ requestsPerSecond: 0, responseP95Seconds: null, responseAvgSeconds: null }),
                point({ requestsPerSecond: null, responseP95Seconds: null }),
            ],
            60,
            4,
            limits,
        );
        expect(requests).toMatchObject({
            total: 240,
            perMinute: 80,
            serverErrorPercent: 7.5,
            clientErrorPercent: 15,
            responseP95MaxSeconds: 1,
        });
        expect(requests?.responseP95Seconds).toBeCloseTo((3 * 0.2 + 1 * 1) / 4);
        expect(requests?.responseAvgSeconds).toBeCloseTo((3 * 0.05 + 1 * 0.5) / 4);
    });

    it("knows nothing of traffic it never read, nor of usage it never recorded", () => {
        expect(summarize([point({ requestsPerSecond: null })], 60, 60, limits).requests).toBeNull();
        expect(summarize([], 60, 60, { cpuCores: null, memoryBytes: null })).toMatchObject({
            points: 0,
            cpu: { nowCores: null, avgCores: null, peakPercentOfLimit: null },
            replicas: { now: null, min: null, max: null },
            requests: null,
        });
    });
});

describe("findings", () => {
    it("names memory near its limit, busy CPU, restarts, no ready Replica, failing and slow requests", () => {
        const summary = summarize(
            [
                point({ memoryBytesMax: 480 * MB, cpuCores: 0.48, restarts: 2 }),
                point({
                    replicas: 0,
                    cpuCores: 0.47,
                    requestsPerSecond: 1,
                    responses5xxPerSecond: 0.1,
                    responseP95Seconds: 4.1,
                }),
            ],
            60,
            2,
            limits,
        );
        expect(findings(summary, limits, levels, 1).map(({ kind, level, message }) => [kind, level, message])).toEqual([
            [
                "memory",
                "warn",
                "Memory peaked at 94% of its 512 MB limit per Replica, and averaged 39%. A Replica that reaches the limit is stopped and restarted: raise resources.memoryLimit, or find what keeps growing.",
            ],
            [
                "cpu",
                "warn",
                "CPU averaged 95% of its 0.5 cores limit per Replica, so requests wait for CPU. Raise resources.cpuLimit or add Replicas.",
            ],
            [
                "restarts",
                "warn",
                "2 restarts in this range. The logs before each say why; memory at its limit and a failing health check are the usual causes.",
            ],
            ["replicas", "warn", "No Replica was ready for about 1 minute, so the App did not answer then."],
            ["errors", "warn", "5% of its 120 requests failed with a 5xx error. Its logs say why."],
            [
                "latency",
                "warn",
                "95% of requests took up to 2.1 s, and up to 4.1 s at the slowest. Check CPU and memory, and the services and databases it calls.",
            ],
        ]);
    });

    it("notes a CPU peak, gaps in the history, and an App scaled to none", () => {
        const peaked = summarize([point({ cpuCoresMax: 0.46 }), point({ replicas: 0 })], 60, 10, limits);
        expect(findings(peaked, limits, levels, 0)).toEqual([
            {
                kind: "cpu",
                level: "info",
                message: "CPU reached 92% of its 0.5 cores limit per Replica at its busiest, and averaged 20%.",
            },
            {
                kind: "coverage",
                level: "info",
                message:
                    "Usage was recorded for 2 of 10 points: the App is newer than the range, or Fastploy could not reach its Compute at the other times.",
            },
        ]);
        expect(findings(summarize([], 60, 60, limits), limits, levels, 1)).toEqual([
            expect.objectContaining({ kind: "coverage", message: expect.stringMatching(/^No usage was recorded/) }),
        ]);
        // A quiet App's few failed requests say nothing.
        const quiet = summarize([point({ responses5xxPerSecond: 0.1, responseP95Seconds: 9 })], 10, 1, limits);
        expect(findings(quiet, limits, levels, 1)).toEqual([]);
    });
});

describe("deploymentChanges", () => {
    const side = (overrides: Partial<AppMetricPoint>) => summarize([point(overrides), point(overrides)], 60, 2, limits);
    const label = "the deploy of abc1234";

    it("says what got worse after a deploy, and what got better", () => {
        const before = side({ responses5xxPerSecond: 0, responseP95Seconds: 0.1 });
        const after = side({
            responses5xxPerSecond: 0.04,
            responseP95Seconds: 0.9,
            memoryBytes: 300 * MB,
            cpuCores: 0.2,
            restarts: 1,
        });
        expect(deploymentChanges(before, after, label, levels).map(({ level, message }) => [level, message])).toEqual([
            ["warn", "After the deploy of abc1234, the 95th percentile response time went from 100 ms to 900 ms."],
            ["warn", "After the deploy of abc1234, the share of requests failing with 5xx went from 0% to 4%."],
            ["warn", "After the deploy of abc1234, average memory went from 200 MB to 300 MB."],
            ["warn", "After the deploy of abc1234, average CPU went from 0.1 cores to 0.2 cores."],
            ["warn", "After the deploy of abc1234, restarts went from 0 to 2."],
        ]);
        expect(deploymentChanges(after, before, label, levels).map(({ level }) => level)).toEqual(["info", "info"]);
    });

    it("says when nothing clearly changed, or there is too little to compare", () => {
        const steady = side({ responseP95Seconds: 0.12 });
        expect(deploymentChanges(side({}), steady, label, levels)).toEqual([
            {
                kind: "deployment",
                level: "info",
                message:
                    "No clear change after the deploy of abc1234: response times, failing requests, CPU, memory and restarts stayed about the same.",
            },
        ]);
        expect(deploymentChanges(summarize([], 60, 60, limits), steady, label, levels)[0].message).toBe(
            "There is not enough usage on both sides of the deploy of abc1234 to compare.",
        );
    });
});

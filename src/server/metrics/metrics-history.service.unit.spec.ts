vi.mock("../adapters/db.client", () => ({ default: { client: {} } }));
vi.mock("./usage-sampler.service", () => ({ default: {} }));

import { appLivePoint, retentionMs, serversLivePoint } from "./metrics-history.service";
import type { AppUsage, ServerUsage, UsageSample } from "./usage-sample.utils";

const HOUR = 3_600_000;

const server = (cpuCores: number): ServerUsage => ({
    cpuCores,
    cpuCapacity: 2,
    memoryBytes: 100,
    memoryCapacity: 400,
    diskUsedBytes: 10,
    diskCapacity: 50,
    networkInBytesPerSecond: 3,
    networkOutBytesPerSecond: 1,
});

const app: AppUsage = {
    cpuCores: 0.25,
    memoryBytes: 64,
    networkInBytesPerSecond: 5,
    networkOutBytesPerSecond: 6,
    replicas: 2,
    restarts: 1,
    volumeUsedBytes: null,
    requests: 20,
    responses2xx: 18,
    responses3xx: 0,
    responses4xx: 0,
    responses5xx: 2,
    responseSecondsSum: 4,
    responseP95Seconds: 0.5,
    rateLimitedRequests: 3,
    blockedRequests: 0,
};

const usage = (at: number, servers: [string, ServerUsage][], apps: [string, AppUsage][] = []): UsageSample => ({
    at,
    intervalSeconds: 10,
    servers: new Map(servers),
    apps: new Map(apps),
    replicaCpuCores: new Map(),
    volumeUsedBytes: new Map(),
});

it("keeps each resolution as long as the longest range that reads it, plus two rows", () => {
    expect(retentionMs("MINUTE")).toBe(HOUR + 2 * 60_000);
    expect(retentionMs("SIX_HOURS")).toBe(30 * 24 * HOUR + 12 * HOUR);
});

it("turns an App's live usage into a point with rates per second", () => {
    expect(appLivePoint(usage(1000, [], [["app-1", app]]), "app-1")).toEqual({
        at: 1000,
        cpuCores: 0.25,
        cpuCoresMax: 0.25,
        memoryBytes: 64,
        memoryBytesMax: 64,
        networkInBytesPerSecond: 5,
        networkOutBytesPerSecond: 6,
        replicas: 2,
        restarts: 1,
        volumeUsedBytes: null,
        requestsPerSecond: 2,
        responses2xxPerSecond: 1.8,
        responses3xxPerSecond: 0,
        responses4xxPerSecond: 0,
        responses5xxPerSecond: 0.2,
        responseAvgSeconds: 0.2,
        responseP95Seconds: 0.5,
        rateLimitedPerSecond: 0.3,
        blockedPerSecond: 0,
    });
    expect(appLivePoint(usage(1000, []), "app-1")).toBeUndefined();
});

it("sums Servers' live usage across Computes, or picks one Server", () => {
    const usages = [
        usage(1000, [
            ["a", server(1)],
            ["b", server(0.5)],
        ]),
        usage(2000, [["c", server(2)]]),
    ];
    expect(serversLivePoint(usages)).toMatchObject({
        at: 2000,
        cpuCores: 3.5,
        cpuCapacity: 6,
        networkInBytesPerSecond: 9,
    });
    expect(serversLivePoint(usages, "b")).toMatchObject({ cpuCores: 0.5, cpuCoresMax: 0.5, memoryBytesMax: 100 });
    expect(serversLivePoint(usages, "missing")).toBeUndefined();
});

import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { type AgentProxyStats, agentProxyStatsZodModel } from "@/shared/agent-protocol/v1/proxy";
import { type AgentRuntimeStats, agentRuntimeStatsZodModel } from "@/shared/agent-protocol/v1/runtime";
import {
    deriveUsage,
    emptySample,
    histogramQuantile,
    type RawSample,
    readProxyStats,
    readReplicas,
    readServerStats,
    type SampledReplica,
} from "./usage-sample.utils";

const T0 = Date.parse("2026-12-04T10:05:00Z");
const MINUTE = 60_000;
const iso = (at: number) => new Date(at).toISOString();
const APP = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff";
const DB = "0b6f3c1e-7d2a-4c59-9f1e-2a8b7c6d5e4f";
const SERVER = { name: "srv-1", cpuCapacity: 4, memoryCapacity: 8 * 1024 ** 3 };
const BUCKETS = [0.01, 0.1, 1];

const runtimeFixture = agentRuntimeStatsZodModel.parse(protocolV1Fixture("runtime.stats.json"));
const proxyFixture = agentProxyStatsZodModel.parse(protocolV1Fixture("proxy.stats.json"));

const replica = (id: string, options: Partial<SampledReplica> = {}): SampledReplica => ({
    id,
    appId: APP,
    role: "APP",
    desiredState: "RUN",
    ready: true,
    restarts: 0,
    createdAt: new Date(T0 - 3_600_000),
    ...options,
});

type Readings = {
    serverCpuSeconds: number;
    rx: number;
    containerCpuSeconds: number;
    containerRx: number;
    restarts?: number;
    startedAt?: number;
    traffic?: { requests: number; ok: number; errors: number; seconds: number; buckets: number[]; refused?: number };
    proxyStartedAt?: number;
};

function runtimeStats(at: number, readings: Readings): AgentRuntimeStats {
    return {
        at: iso(at),
        server: {
            bootedAt: iso(T0 - 86_400_000),
            cpuUsageMicros: readings.serverCpuSeconds * 1e6,
            memoryBytes: 2 * 1024 ** 3,
            networkRxBytes: readings.rx * 10,
            networkTxBytes: readings.rx * 5,
            diskUsedBytes: 60,
            diskCapacityBytes: 100,
        },
        containers: [
            {
                id: "r-web1",
                startedAt: iso(readings.startedAt ?? T0 - 3_600_000),
                cpuUsageMicros: readings.containerCpuSeconds * 1e6,
                memoryBytes: 300,
                memoryLimitBytes: null,
                pids: 3,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                networkRxBytes: readings.containerRx,
                networkTxBytes: readings.containerRx / 2,
                volumes: [{ volume: "vol-data", usedBytes: 5000, capacityBytes: 10_000 }],
            },
            // Not a Replica of this Compute's: left out.
            { ...runtimeFixture.containers[1], id: "r-unknown" },
        ],
    };
}

function proxyStats(readings: Readings): AgentProxyStats {
    const traffic = readings.traffic ?? { requests: 0, ok: 0, errors: 0, seconds: 0, buckets: [0, 0, 0, 0] };
    const totals = {
        requests: traffic.requests,
        responses: { "2xx": traffic.ok, "3xx": 0, "4xx": 0, "5xx": traffic.errors },
        durationSeconds: traffic.seconds,
        buckets: traffic.buckets,
        rateLimited: traffic.refused ?? 0,
        blocked: 0,
    };
    const app = { requests: 0, ratePerSecond: 0, p50: 0, p95: 0, inFlight: 0, rateLimited: 0, blocked: 0, totals };
    return {
        startedAt: iso(readings.proxyStartedAt ?? T0 - 86_400_000),
        latencyBuckets: BUCKETS,
        apps: { [APP]: app, "app-elsewhere": app },
    };
}

function sampleAt(at: number, readings: Readings, options: { proxy?: boolean } = {}) {
    const sample = emptySample(at);
    const appOfContainer = readReplicas(sample, [replica("r-web1", { restarts: readings.restarts ?? 0 })]);
    readServerStats(sample, SERVER, runtimeStats(at, readings), appOfContainer);
    if (options.proxy ?? true) readProxyStats(sample, SERVER.name, proxyStats(readings), new Set([APP]));
    return sample;
}

describe("the Agent's statistics", () => {
    it("read the protocol's fixtures into a sample: the Server, each Replica's App, and the proxy's counts", () => {
        const sample = emptySample(T0);
        const appOfContainer = readReplicas(sample, [
            replica("r-7f3k2m"),
            replica("r-q4w8zt", { appId: DB, role: "POOLER", ready: true, restarts: 2 }),
        ]);
        readServerStats(sample, SERVER, runtimeFixture, appOfContainer);
        readProxyStats(sample, "srv-1", proxyFixture, new Set([APP]));

        expect(sample.servers.get("srv-1")).toEqual({
            cpuCapacity: 4,
            memoryCapacity: 8 * 1024 ** 3,
            memoryBytes: 1124827136,
            diskUsedBytes: 21474836480,
            diskCapacity: 85899345920,
        });
        expect(sample.counters.get("server:srv-1\tcpu\tserver")).toEqual({
            value: 60550000,
            time: T0,
            startedAt: Date.parse("2026-12-01T06:00:00Z"),
        });
        expect(sample.counters.get(`app:${APP}\tcpu\tr-7f3k2m`)).toMatchObject({
            value: 18250000,
            startedAt: Date.parse("2026-12-04T09:00:00Z"),
        });
        expect(sample.counters.get(`app:${APP}\trx\tr-7f3k2m`)?.value).toBe(8192);
        // A pooler runs for its database without being one of its Replicas; without a veth it has no traffic.
        expect(sample.apps.get(APP)).toEqual({
            memoryBytes: 73400320,
            replicas: 1,
            volumes: new Map([["vol-6f1e2d3c4b5a", 734003200]]),
        });
        expect(sample.apps.get(DB)).toMatchObject({ memoryBytes: 1048576, replicas: 0 });
        expect(sample.counters.has(`app:${DB}\trx\tr-q4w8zt`)).toBe(false);
        expect(sample.counters.has(`app:${DB}\trestarts\tr-q4w8zt`)).toBe(false);
        expect(sample.counters.get(`app:${APP}\trequests\tproxy:srv-1`)?.value).toBe(51234);
        expect(sample.counters.get(`app:${APP}\t5xx\tproxy:srv-1`)?.value).toBe(134);
        expect(sample.counters.get(`app:${APP}\tle:0.025\tproxy:srv-1`)?.value).toBe(39100);
        expect(sample.counters.get(`app:${APP}\tle:+Inf\tproxy:srv-1`)?.value).toBe(51234);
        expect(sample.trafficRead).toBe(true);
    });

    it("count a ready Replica only while it should run, as the App's live status does", () => {
        const sample = emptySample(T0);
        readReplicas(sample, [
            replica("r-new1"),
            replica("r-new2"),
            replica("r-old1", { desiredState: "DRAIN" }),
            replica("r-old2", { desiredState: "STOP" }),
        ]);
        expect(sample.apps.get(APP)?.replicas).toBe(2);
    });
});

describe("histogramQuantile", () => {
    it("interpolates within the bucket the rank falls in", () => {
        const buckets = new Map([
            [0.1, 50],
            [0.5, 90],
            [1, 100],
            [Number.POSITIVE_INFINITY, 100],
        ]);
        expect(histogramQuantile(buckets, 0.95)).toBeCloseTo(0.75);
        expect(histogramQuantile(buckets, 0.5)).toBeCloseTo(0.1);
    });

    it("counts requests past the last bound as that bound, and has no answer without requests", () => {
        expect(
            histogramQuantile(
                new Map([
                    [1, 1],
                    [Number.POSITIVE_INFINITY, 10],
                ]),
                0.95,
            ),
        ).toBe(1);
        expect(histogramQuantile(new Map([[Number.POSITIVE_INFINITY, 0]]), 0.95)).toBeNull();
        expect(histogramQuantile(new Map(), 0.95)).toBeNull();
    });
});

describe("deriveUsage", () => {
    const traffic0 = { requests: 100, ok: 100, errors: 0, seconds: 5, buckets: [0, 100, 0, 0] };
    const traffic1 = { requests: 200, ok: 190, errors: 10, seconds: 10, buckets: [0, 190, 10, 0], refused: 4 };

    it("turns counters into rates and counts over the interval, and keeps gauges as read", () => {
        const before = sampleAt(T0, {
            serverCpuSeconds: 100,
            rx: 1000,
            containerCpuSeconds: 10,
            containerRx: 1000,
            restarts: 1,
            traffic: traffic0,
        });
        const after = sampleAt(T0 + MINUTE, {
            serverCpuSeconds: 160,
            rx: 7000,
            containerCpuSeconds: 13,
            containerRx: 7000,
            restarts: 2,
            traffic: traffic1,
        });
        const usage = deriveUsage(before, after);

        expect(usage.intervalSeconds).toBe(60);
        expect(usage.servers.get("srv-1")).toEqual({
            cpuCores: 1,
            cpuCapacity: 4,
            memoryBytes: 2 * 1024 ** 3,
            memoryCapacity: 8 * 1024 ** 3,
            diskUsedBytes: 60,
            diskCapacity: 100,
            networkInBytesPerSecond: 1000,
            networkOutBytesPerSecond: 500,
        });
        const app = usage.apps.get(APP);
        expect(app).toMatchObject({
            cpuCores: 0.05,
            memoryBytes: 300,
            networkInBytesPerSecond: 100,
            networkOutBytesPerSecond: 50,
            replicas: 1,
            restarts: 1,
            volumeUsedBytes: 5000,
            requests: 100,
            responses2xx: 90,
            responses5xx: 10,
            responses4xx: 0,
            rateLimitedRequests: 4,
            blockedRequests: 0,
        });
        expect(app?.responseSecondsSum).toBeCloseTo(5);
        // 90 of the 100 under 100 ms, 10 under 1 s.
        expect(app?.responseP95Seconds).toBeCloseTo(0.55);
        // Each Replica's own CPU, for the autoscaler; a container of no Replica is left out.
        expect([...usage.replicaCpuCores]).toEqual([["r-web1", 0.05]]);
        // What each mounted Volume's filesystem uses, by its handle, for the Volumes' own usage.
        expect([...usage.volumeUsedBytes]).toEqual([["vol-data", 5000]]);
    });

    it("counts a container that ran again since the last sample from its new start", () => {
        const before = sampleAt(T0, { serverCpuSeconds: 100, rx: 0, containerCpuSeconds: 2, containerRx: 0 });
        // Restarted 30 s ago and already used more CPU than its previous run did in all.
        const after = sampleAt(T0 + MINUTE, {
            serverCpuSeconds: 160,
            rx: 0,
            containerCpuSeconds: 6,
            containerRx: 0,
            startedAt: T0 + 30_000,
        });
        expect(deriveUsage(before, after).apps.get(APP)?.cpuCores).toBeCloseTo(0.2);
    });

    it("counts a counter that went down from zero", () => {
        const before = sampleAt(T0, { serverCpuSeconds: 100, rx: 0, containerCpuSeconds: 500, containerRx: 1000 });
        const after = sampleAt(T0 + MINUTE, { serverCpuSeconds: 160, rx: 0, containerCpuSeconds: 6, containerRx: 600 });
        expect(deriveUsage(before, after).apps.get(APP)).toMatchObject({ cpuCores: 0.1, networkInBytesPerSecond: 10 });
    });

    it("keeps a source's last rate when it has no new reading since the last sample", () => {
        const first = sampleAt(T0, { serverCpuSeconds: 100, rx: 0, containerCpuSeconds: 10, containerRx: 0 });
        const second = sampleAt(T0 + MINUTE, { serverCpuSeconds: 160, rx: 0, containerCpuSeconds: 16, containerRx: 0 });
        deriveUsage(first, second);
        const third = sampleAt(T0 + MINUTE + 5_000, {
            serverCpuSeconds: 160,
            rx: 0,
            containerCpuSeconds: 16,
            containerRx: 0,
        });
        for (const counter of third.counters.values()) counter.time = T0 + MINUTE;
        expect(deriveUsage(second, third).servers.get("srv-1")?.cpuCores).toBe(1);
    });

    it("leaves out what it cannot compare, and has no request figures when a proxy was not read", () => {
        const after = sampleAt(T0 + MINUTE, { serverCpuSeconds: 160, rx: 0, containerCpuSeconds: 13, containerRx: 0 });
        const usage = deriveUsage(emptySample(T0), after);
        // Started long before the first sample: no baseline, no rate.
        expect(usage.servers.size).toBe(0);
        expect(usage.apps.size).toBe(0);

        const before = sampleAt(T0, { serverCpuSeconds: 1, rx: 0, containerCpuSeconds: 1, containerRx: 0 });
        const unread = sampleAt(
            T0 + MINUTE,
            { serverCpuSeconds: 2, rx: 0, containerCpuSeconds: 2, containerRx: 0 },
            { proxy: false },
        );
        expect(deriveUsage(before, unread).apps.get(APP)).toMatchObject({
            requests: null,
            responses2xx: null,
            responseSecondsSum: null,
            responseP95Seconds: null,
            rateLimitedRequests: null,
            blockedRequests: null,
        });
    });

    it("counts a Replica that started since the last sample from zero, and one of unknown start from the next", () => {
        const before = emptySample(T0);
        readServerStats(
            before,
            SERVER,
            runtimeStats(T0, { serverCpuSeconds: 100, rx: 0, containerCpuSeconds: 0, containerRx: 0 }),
            new Map(),
        );
        const after = emptySample(T0 + MINUTE);
        const appOfContainer = readReplicas(after, [
            replica("r-web1", { ready: false, createdAt: new Date(T0 + 20_000) }),
        ]);
        const stats = runtimeStats(T0 + MINUTE, {
            serverCpuSeconds: 130,
            rx: 0,
            containerCpuSeconds: 3,
            containerRx: 0,
            startedAt: T0 + 30_000,
        });
        readServerStats(after, SERVER, stats, appOfContainer);
        const app = deriveUsage(before, after).apps.get(APP);
        expect(app?.cpuCores).toBeCloseTo(0.1);
        expect(app).toMatchObject({ replicas: 0, volumeUsedBytes: 5000 });

        const unknown = emptySample(T0 + MINUTE);
        readServerStats(
            unknown,
            SERVER,
            { ...stats, containers: stats.containers.map((container) => ({ ...container, startedAt: null })) },
            readReplicas(unknown, [replica("r-web1")]),
        );
        expect(deriveUsage(before, unknown).apps.has(APP)).toBe(false);
    });
});

describe("request counts", () => {
    const readings = (requests: number, proxyStartedAt?: number): Readings => ({
        serverCpuSeconds: 1,
        rx: 0,
        containerCpuSeconds: 1,
        containerRx: 0,
        traffic: { requests, ok: requests, errors: 0, seconds: 0, buckets: [requests, 0, 0, 0] },
        proxyStartedAt,
    });
    const withoutApp = (sample: RawSample) => {
        for (const key of [...sample.counters.keys()]) if (key.endsWith("\tproxy:srv-1")) sample.counters.delete(key);
        return sample;
    };

    it("counts an App the proxy first counted since a read of it in whole", () => {
        const before = withoutApp(sampleAt(T0, readings(0)));
        const after = sampleAt(T0 + MINUTE, readings(8));
        expect(deriveUsage(before, after).apps.get(APP)?.requests).toBe(8);
    });

    it("does not count a whole history when the read before missed the proxy", () => {
        const before = sampleAt(T0, readings(0), { proxy: false });
        const after = sampleAt(T0 + MINUTE, readings(5000));
        expect(deriveUsage(before, after).apps.get(APP)).toMatchObject({ requests: null, responseP95Seconds: null });
    });

    it("counts from zero after the proxy started again", () => {
        const before = sampleAt(T0, readings(5000));
        const after = sampleAt(T0 + MINUTE, readings(7000, T0 + 30_000));
        expect(deriveUsage(before, after).apps.get(APP)?.requests).toBe(7000);
    });

    it("reports unknown traffic until all entrances have comparable counters", () => {
        const before = sampleAt(T0, readings(100));
        const after = sampleAt(T0 + MINUTE, readings(200));
        readProxyStats(after, "second", proxyStats(readings(400)), new Set([APP]));
        expect(deriveUsage(before, after).apps.get(APP)?.requests).toBeNull();
        const idle = sampleAt(T0 + 2 * MINUTE, readings(200));
        readProxyStats(idle, "second", proxyStats(readings(400)), new Set([APP]));
        expect(deriveUsage(after, idle).apps.get(APP)?.requests).toBe(0);
    });
});

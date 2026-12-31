const mocks = vi.hoisted(() => ({
    servers: vi.fn(),
    replicas: vi.fn(),
    apps: vi.fn(),
    serverStats: vi.fn(),
    proxyStats: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            computeNode: { findMany: mocks.servers },
            replica: { findMany: mocks.replicas },
            app: { findMany: mocks.apps },
        },
    },
}));
vi.mock("../runtime/runtime-client", () => ({
    default: { serverStats: mocks.serverStats, proxyStats: mocks.proxyStats },
}));

import usageSamplerService, { LIVE_SAMPLE_MS } from "./usage-sampler.service";

const T0 = Date.parse("2026-12-04T10:00:00Z");
const APP = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff";
const iso = (at: number) => new Date(at).toISOString();

let cpuSeconds = 0;
let requests = 0;

function runtimeStats() {
    cpuSeconds += 30;
    return {
        at: iso(Date.now()),
        server: {
            bootedAt: iso(T0 - 86_400_000),
            cpuUsageMicros: cpuSeconds * 1e6,
            memoryBytes: 1024,
            networkRxBytes: 0,
            networkTxBytes: 0,
            diskUsedBytes: 10,
            diskCapacityBytes: 100,
        },
        containers: [
            {
                id: "r-web1",
                startedAt: iso(T0 - 3_600_000),
                cpuUsageMicros: cpuSeconds * 1e5,
                memoryBytes: 300,
                memoryLimitBytes: null,
                pids: 1,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                networkRxBytes: 0,
                networkTxBytes: 0,
                volumes: [{ volume: "vol-data", usedBytes: 480, capacityBytes: 1000 }],
            },
        ],
    };
}

function proxyStats() {
    requests += 10;
    const totals = {
        requests,
        responses: { "2xx": requests, "3xx": 0, "4xx": 0, "5xx": 0 },
        durationSeconds: 0,
        buckets: [requests, 0],
        rateLimited: 0,
        blocked: 0,
    };
    return {
        startedAt: iso(T0 - 86_400_000),
        latencyBuckets: [0.1],
        apps: {
            [APP]: { requests, ratePerSecond: 0, p50: 0, p95: 0, inFlight: 0, rateLimited: 0, blocked: 0, totals },
        },
    };
}

beforeEach(() => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    for (const mock of Object.values(mocks)) mock.mockReset();
    cpuSeconds = 0;
    requests = 0;
    usageSamplerService.firstLiveGapMs = 0;
    mocks.servers.mockResolvedValue([
        { id: "server-1", name: "srv-1", cpuMillis: 2000, memoryBytes: BigInt(4 * 1024 ** 3), capabilities: ["proxy"] },
        { id: "server-2", name: "srv-2", cpuMillis: null, memoryBytes: null, capabilities: [] },
    ]);
    mocks.replicas.mockResolvedValue([
        {
            id: "r-web1",
            appId: APP,
            role: "APP",
            desiredState: "RUN",
            ready: true,
            restarts: 0,
            createdAt: new Date(T0 - 3_600_000),
        },
    ]);
    mocks.apps.mockResolvedValue([{ id: APP }]);
    mocks.serverStats.mockImplementation(async (serverId: string) => {
        if (serverId === "server-2") throw new Error("down");
        return runtimeStats();
    });
    mocks.proxyStats.mockImplementation(async () => proxyStats());
});

afterEach(() => vi.useRealTimers());

it("samples CPU for autoscaling without listing Apps or reading proxy traffic", async () => {
    await usageSamplerService.sample("compute-scale", "autoscale");
    vi.setSystemTime(T0 + 60_000);
    const usage = await usageSamplerService.sample("compute-scale", "autoscale");
    expect(usage?.apps.get(APP)?.cpuCores).toBeCloseTo(0.05);
    expect(mocks.apps).not.toHaveBeenCalled();
    expect(mocks.proxyStats).not.toHaveBeenCalled();
});

it("compares each sample with the consumer's last one, and reads every Agent of the Compute", async () => {
    expect(await usageSamplerService.sample("compute-1", "history")).toBeUndefined();
    vi.setSystemTime(T0 + 60_000);
    const usage = await usageSamplerService.sample("compute-1", "history");

    expect(usage?.intervalSeconds).toBe(60);
    // Capacity is the Server's facts; a Server whose Agent did not answer is left out.
    expect(usage?.servers.get("srv-1")).toMatchObject({ cpuCores: 0.5, cpuCapacity: 2, memoryCapacity: 4 * 1024 ** 3 });
    expect(usage?.servers.has("srv-2")).toBe(false);
    expect(usage?.apps.get(APP)).toMatchObject({ cpuCores: 0.05, replicas: 1, requests: 10 });
    expect(mocks.servers).toHaveBeenCalledWith({
        where: { computeId: "compute-1", status: "ACTIVE" },
        select: { id: true, name: true, cpuMillis: true, memoryBytes: true, capabilities: true },
    });
    expect(mocks.replicas).toHaveBeenCalledWith({
        where: { server: { computeId: "compute-1" }, phase: { notIn: ["LOST", "STOPPED"] } },
        select: { id: true, appId: true, role: true, desiredState: true, ready: true, restarts: true, createdAt: true },
    });
    expect(mocks.serverStats).toHaveBeenCalledWith("server-1", expect.any(AbortSignal));
    // Only a Server running the proxy is asked for its requests.
    expect(mocks.proxyStats).toHaveBeenCalledTimes(2);
    expect(mocks.proxyStats).toHaveBeenCalledWith("server-1", expect.any(AbortSignal));

    // Too long since the last sample to call it one interval.
    vi.setSystemTime(T0 + 10 * 60_000);
    expect(await usageSamplerService.sample("compute-1", "history")).toBeUndefined();
});

it("serves one live sample to everyone watching, and starts from the history sample", async () => {
    await usageSamplerService.sample("compute-2", "history");
    vi.setSystemTime(T0 + 20_000);
    const [first, second] = await Promise.all([
        usageSamplerService.live("compute-2"),
        usageSamplerService.live("compute-2"),
    ]);
    expect(first).toBe(second);
    expect(first?.intervalSeconds).toBe(20);
    expect(mocks.serverStats).toHaveBeenCalledTimes(4);

    vi.setSystemTime(T0 + 20_000 + LIVE_SAMPLE_MS);
    expect((await usageSamplerService.live("compute-2"))?.intervalSeconds).toBe(10);
});

it("reads each of an App's own Replicas' CPU from the live sample, leaving out the ones it could not compare", async () => {
    await usageSamplerService.sample("compute-8", "history");
    vi.setSystemTime(T0 + 20_000);
    const sampled = await mocks.replicas();
    // The App's own Replicas: the second has no reading in the sample.
    mocks.replicas.mockImplementation(async (query: { where: { appId?: string } }) =>
        query.where.appId ? [{ id: "r-web1" }, { id: "r-web2" }] : sampled,
    );

    expect(await usageSamplerService.liveReplicaCpu("compute-8", APP)).toEqual([
        { replicaId: "r-web1", cpuCores: 0.15 },
    ]);
    expect(mocks.replicas).toHaveBeenCalledWith({
        where: { appId: APP, role: "APP", phase: { notIn: ["LOST", "STOPPED"] } },
        select: { id: true },
    });
});

it("reads what each mounted Volume's filesystem uses from the live samples of the Computes asked", async () => {
    await usageSamplerService.sample("compute-9", "history");
    vi.setSystemTime(T0 + 20_000);
    expect([...(await usageSamplerService.volumeUsed(["compute-9"]))]).toEqual([["vol-data", 480]]);
    expect([...(await usageSamplerService.volumeUsed([]))]).toEqual([]);
});

it("reads twice a moment apart for a first live sample with nothing recent to compare", async () => {
    const usage = await usageSamplerService.live("compute-6");
    expect(usage?.servers.get("srv-1")?.cpuCapacity).toBe(2);
    expect(mocks.serverStats).toHaveBeenCalledTimes(4);
});

it("answers live usage it cannot read with nothing", async () => {
    mocks.servers.mockRejectedValueOnce(new Error("unreachable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await usageSamplerService.live("compute-3")).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[Metrics] Live usage of Compute compute-3 not read", expect.any(Error));
    warn.mockRestore();
});

it("knows no usage of a Compute none of whose Servers answers, rather than none used", async () => {
    mocks.serverStats.mockRejectedValue(new Error("unreachable"));
    expect(await usageSamplerService.live("compute-7")).toBeUndefined();
    expect(mocks.serverStats).toHaveBeenCalledTimes(2);
    await usageSamplerService.sample("compute-7", "history");
    expect(await usageSamplerService.sample("compute-7", "history")).toBeUndefined();
});

it("leaves request figures unknown when a proxy cannot be read, and says so once until it can", async () => {
    mocks.proxyStats.mockRejectedValue(new Error("fastploy-proxy does not answer"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await usageSamplerService.sample("compute-4", "history");
    vi.setSystemTime(T0 + 60_000);
    const usage = await usageSamplerService.sample("compute-4", "history");
    expect(usage?.apps.get(APP)?.requests).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[Metrics] Request counts of Compute compute-4 not read", expect.any(Error));

    mocks.proxyStats.mockImplementation(async () => proxyStats());
    vi.setSystemTime(T0 + 120_000);
    await usageSamplerService.sample("compute-4", "history");
    mocks.proxyStats.mockRejectedValue(new Error("fastploy-proxy does not answer"));
    vi.setSystemTime(T0 + 180_000);
    await usageSamplerService.sample("compute-4", "history");
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
});

it("has no request figures on a Compute without a proxy", async () => {
    mocks.servers.mockResolvedValue([
        { id: "server-1", name: "srv-1", cpuMillis: 2000, memoryBytes: BigInt(1), capabilities: [] },
    ]);
    await usageSamplerService.sample("compute-5", "history");
    vi.setSystemTime(T0 + 60_000);
    const usage = await usageSamplerService.sample("compute-5", "history");
    expect(mocks.proxyStats).not.toHaveBeenCalled();
    expect(usage?.apps.get(APP)).toMatchObject({ cpuCores: 0.05, requests: null });
});

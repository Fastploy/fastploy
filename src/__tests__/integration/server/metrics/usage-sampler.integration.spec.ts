import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import computeServerService from "@/server/compute/compute-server.service";
import metricsHistoryService, { appLivePoint, serversLivePoint } from "@/server/metrics/metrics-history.service";
import usageSamplerService from "@/server/metrics/usage-sampler.service";
import type { AgentProxyStats } from "@/shared/agent-protocol/v1/proxy";
import type { AgentRuntimeStats } from "@/shared/agent-protocol/v1/runtime";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-04T10:00:00Z");
const iso = (at: number) => new Date(at).toISOString();

/**
 * One Server's Agent as its counters grow: each read of its statistics adds `cpuPerRead` seconds of CPU to the Server
 * and a tenth of that to each container it runs, and each read of its proxy adds 60 requests, 6 of them failing.
 */
class GrowingServer {
    private reads = 0;
    private proxyReads = 0;

    constructor(
        private readonly containers: string[],
        private readonly appIds: string[],
        private readonly cpuPerRead = 30,
    ) {}

    stats = (): AgentRuntimeStats => {
        this.reads += 1;
        const cpu = this.reads * this.cpuPerRead * 1e6;
        return {
            at: iso(Date.now()),
            server: {
                bootedAt: iso(T0 - 86_400_000),
                cpuUsageMicros: cpu,
                memoryBytes: 2 * 1024 ** 3,
                networkRxBytes: this.reads * 600_000,
                networkTxBytes: this.reads * 300_000,
                diskUsedBytes: 20 * 1024 ** 3,
                diskCapacityBytes: 80 * 1024 ** 3,
            },
            containers: this.containers.map((id) => ({
                id,
                startedAt: iso(T0 - 3_600_000),
                cpuUsageMicros: cpu / 10,
                memoryBytes: 100 * 1024 ** 2,
                memoryLimitBytes: null,
                pids: 4,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                networkRxBytes: this.reads * 6_000,
                networkTxBytes: this.reads * 12_000,
                volumes: [{ volume: "vol-data", usedBytes: 1024 ** 3, capacityBytes: 10 * 1024 ** 3 }],
            })),
        };
    };

    proxyStats = (): AgentProxyStats => {
        this.proxyReads += 1;
        const requests = this.proxyReads * 60;
        const totals = {
            requests,
            responses: { "2xx": requests - this.proxyReads * 6, "3xx": 0, "4xx": 0, "5xx": this.proxyReads * 6 },
            durationSeconds: requests * 0.05,
            buckets: [0, requests, 0],
            rateLimited: this.proxyReads * 2,
            blocked: 0,
        };
        const app = { requests: 60, ratePerSecond: 1, p50: 0.05, p95: 0.09, inFlight: 0, rateLimited: 2, blocked: 0 };
        return {
            startedAt: iso(T0 - 86_400_000),
            latencyBuckets: [0.01, 0.1],
            apps: Object.fromEntries(this.appIds.map((appId) => [appId, { ...app, totals }])),
        };
    };

    answer(server: FakeServer) {
        server.streams.stats = this.stats;
        server.streams.proxyStats = this.proxyStats;
    }
}

/**
 * The usage sampler reads the FakeAgent's statistics and proxy streams through the gateway, with the Replica rows in
 * PostgreSQL naming which App each container runs, and fills the history rows and the live points the charts read.
 */
describe("Usage statistics from the Agent", () => {
    const ctx = createPrismaTestContext("usage-sampler");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "usage-sampler-integration-secret");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "usage-sampler-integration-gateway-key-0001");
        usageSamplerService.firstLiveGapMs = 0;
    });
    afterEach(async () => {
        vi.useRealTimers();
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** A READY Compute of two Servers on the FakeAgent; `web` has a Replica on each, `worker` none. */
    async function setup() {
        const { organization, compute } = await createTestOrganizationAndCompute("usage");
        await db().compute.update({ where: { id: compute.id }, data: { generation: 2 } });
        fake = await startFakeAgent({ computeId: compute.id, servers: 2 });
        // The sessions' challenges expire against the real clock; the readings run on the test's clock.
        vi.useFakeTimers({ now: T0, toFake: ["Date"] });
        const [first, second] = fake.servers as [FakeServer, FakeServer];
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const web = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        const worker = await db().app.create({
            data: { name: "worker", projectId: project.id, environmentId: environment.id },
        });
        for (const [id, serverId] of [
            ["r-web1", first.id],
            ["r-web2", second.id],
        ] as const) {
            await db().replica.create({
                data: { id, appId: web.id, environmentId: environment.id, serverId, phase: "RUNNING", ready: true },
            });
        }
        new GrowingServer(["r-web1"], [web.id]).answer(first);
        // The second Server's proxy has seen no request for the App yet.
        new GrowingServer(["r-web2", "r-stray"], []).answer(second);
        const servers = await db().computeNode.findMany({
            where: { computeId: compute.id },
            select: { name: true, cpuMillis: true },
            orderBy: { name: "asc" },
        });
        return { computeId: compute.id, web, worker, first, second, servers };
    }

    it("records each Server's and App's minute from two readings, and the charts read them", async () => {
        const { computeId, web, worker, servers } = await setup();

        await metricsHistoryService.collect();
        vi.setSystemTime(T0 + MINUTE);
        await metricsHistoryService.collect();

        const rows = await db().serverMetric.findMany({ where: { computeId }, orderBy: { serverName: "asc" } });
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({
            serverName: servers[0]?.name,
            resolution: "MINUTE",
            at: new Date(T0),
            cpuCores: 0.5,
            // The capacity is the Server's facts from its hello.
            cpuCapacity: (servers[0]?.cpuMillis ?? 0) / 1000,
            memoryBytes: 2 * 1024 ** 3,
            diskUsedBytes: 20 * 1024 ** 3,
            diskCapacity: 80 * 1024 ** 3,
            networkInBytesPerSecond: 10_000,
            networkOutBytesPerSecond: 5_000,
        });
        const app = await db().appMetric.findFirstOrThrow({ where: { appId: web.id } });
        expect(app).toMatchObject({
            cpuCores: 0.1,
            memoryBytes: 200 * 1024 ** 2,
            networkInBytesPerSecond: 200,
            networkOutBytesPerSecond: 400,
            replicas: 2,
            restarts: 0,
            volumeUsedBytes: 1024 ** 3,
            requests: 60,
            responses2xx: 54,
            responses5xx: 6,
            rateLimitedRequests: 2,
            blockedRequests: 0,
        });
        // 60 requests, all between 10 and 100 ms.
        expect(app.responseP95Seconds).toBeCloseTo(0.0955);
        // An App with no Replica and no request has nothing to compare: no row rather than an idle one.
        expect(await db().appMetric.count({ where: { appId: worker.id } })).toBe(0);

        vi.setSystemTime(T0 + 2 * MINUTE);
        const series = await metricsHistoryService.appSeries(web.id, "1h");
        expect(series).toEqual([expect.objectContaining({ cpuCores: 0.1, requestsPerSecond: 1, replicas: 2 })]);
        expect(await metricsHistoryService.serverSeries([computeId], "1h")).toEqual([
            expect.objectContaining({ cpuCores: 1, diskCapacity: 160 * 1024 ** 3 }),
        ]);
    });

    it("serves live points and the Servers' usage now, leaving out a Server that does not answer", async () => {
        const { computeId, web, second, servers } = await setup();
        await usageSamplerService.sample(computeId, "history");
        vi.setSystemTime(T0 + 20_000);
        second.reachable = false;

        const live = await usageSamplerService.live(computeId);
        expect(live && appLivePoint(live, web.id)).toMatchObject({
            cpuCores: 0.15,
            replicas: 2,
            requestsPerSecond: null,
        });
        expect(live && serversLivePoint([live])).toMatchObject({ cpuCores: 1.5 });
        await expect(computeServerService.getServerResourceUsage(computeId)).resolves.toEqual([
            {
                name: servers[0]?.name,
                cpuUsage: 1.5,
                cpuCapacity: (servers[0]?.cpuMillis ?? 0) / 1000,
                ramUsage: 2 * 1024 ** 3,
                ramCapacity: expect.any(Number),
                diskUsageAbsolut: 20 * 1024 ** 3,
                diskUsageCapacity: 80 * 1024 ** 3,
            },
        ]);
    });
});

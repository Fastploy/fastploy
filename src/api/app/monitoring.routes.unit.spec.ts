const mocks = vi.hoisted(() => ({
    computes: vi.fn(),
    serverUsage: vi.fn(),
    apps: vi.fn(),
    volumes: vi.fn(),
    series: vi.fn(),
    markers: vi.fn(),
    live: vi.fn(),
    volumeUsed: vi.fn(),
}));
vi.mock("@/server/compute/compute.service", () => ({ default: { getAllForOrganization: mocks.computes } }));
vi.mock("@/server/compute/compute-server.service", () => ({
    default: { getServerResourceUsage: mocks.serverUsage },
}));
vi.mock("@/server/runtime/volume.service", () => ({ default: { usageOfOrganization: mocks.volumes } }));
vi.mock("@/server/apps/monitoring.service", () => ({
    default: { getMonitoringForAllApps: mocks.apps },
}));
vi.mock("@/server/metrics/metrics-history.service", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    default: { serverSeries: mocks.series, computeDeploymentMarkers: mocks.markers },
}));
vi.mock("@/server/metrics/usage-sampler.service", () => ({
    default: { live: mocks.live, volumeUsed: mocks.volumeUsed },
}));

import { appApi, MEMBER } from "./app-api-test.utils";
import { monitoringRoutes } from "./monitoring.routes";

const computes = [
    { id: "c-1", name: "Primary", status: "READY" },
    { id: "c-2", name: "Edge", status: "READY" },
    { id: "c-3", name: "New", status: "SETTING_UP" },
];
const server = { name: "srv-1", cpuUsage: 1, cpuCapacity: 4, ramUsage: 1, ramCapacity: 8 };
const point = {
    at: 1000,
    cpuCores: 1,
    cpuCoresMax: 1,
    cpuCapacity: 4,
    memoryBytes: 1,
    memoryBytesMax: 1,
    memoryCapacity: 8,
    diskUsedBytes: 1,
    diskCapacity: 10,
    networkInBytesPerSecond: 0,
    networkOutBytesPerSecond: 0,
};
const usageRow = (appId: string, computeId: string) => ({
    computeId,
    computeName: computeId,
    projectId: "p",
    projectName: "Shop",
    environmentId: "e",
    environmentName: "Production",
    appName: appId,
    appId,
    measured: true,
    cpuUsage: 0,
    cpuUsagePercent: 0,
    ramUsageBytes: 0,
    currentReplicas: 1,
    replicas: 1,
    autoscalingEnabled: false,
    autoscalingMinReplicas: 1,
    autoscalingMaxReplicas: 1,
});

beforeEach(() => {
    vi.clearAllMocks();
    mocks.computes.mockResolvedValue(computes);
});

describe("Monitoring on /api/app", () => {
    it("lists the Organization's Computes for the picker", async () => {
        const { status, json } = await appApi(monitoringRoutes, MEMBER)("GET", "/monitoring/computes");
        expect(status).toBe(200);
        expect(json).toEqual(computes);
        expect(mocks.computes).toHaveBeenCalledWith("org-1");
    });

    it("reads each ready Compute's Servers, skipping one that does not answer", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.serverUsage.mockImplementation(async (id: string) => {
            if (id === "c-2") throw new Error("offline");
            return [server];
        });
        const call = appApi(monitoringRoutes);
        expect((await call("GET", "/monitoring/servers")).json).toEqual([
            { ...server, computeId: "c-1", computeName: "Primary" },
        ]);
        expect(mocks.serverUsage).not.toHaveBeenCalledWith("c-3");
        expect(warn).toHaveBeenCalledOnce();
        mocks.serverUsage.mockClear();
        await call("GET", "/monitoring/servers", { query: { computeId: "c-1" } });
        expect(mocks.serverUsage.mock.calls).toEqual([["c-1"]]);
    });

    it("lists only the Apps and Volumes the person may read, on the Compute named", async () => {
        mocks.apps.mockResolvedValue([usageRow("a", "c-1"), usageRow("b", "c-2")]);
        expect((await appApi(monitoringRoutes, MEMBER)("GET", "/monitoring/apps")).json).toEqual([]);
        const call = appApi(monitoringRoutes);
        expect((await call("GET", "/monitoring/apps", { query: { computeId: "c-2" } })).json).toEqual([
            usageRow("b", "c-2"),
        ]);
        const row = {
            computeId: "c-1",
            computeName: "c-1",
            projectId: "p",
            projectName: "Shop",
            environmentId: "e",
            environmentName: "Production",
            appName: "a",
            appId: "a",
            volumeId: "v",
            mountPath: "/data",
            usedBytes: 1,
            capacityBytes: 2,
            isBaseVolume: true,
        };
        mocks.volumes.mockResolvedValue([row]);
        const used = new Map([["handle", 1]]);
        mocks.volumeUsed.mockResolvedValue(used);
        expect((await call("GET", "/monitoring/volumes")).json).toEqual([row]);
        // What each Volume's filesystem uses comes from the live usage of the ready Computes, as an App's usage does.
        expect(mocks.volumeUsed).toHaveBeenCalledWith(
            computes.filter(({ status }) => status === "READY").map(({ id }) => id),
        );
        expect(mocks.volumes).toHaveBeenCalledWith("org-1", used);
    });

    it("reads the Servers' history over a range, and refuses a range it does not know", async () => {
        mocks.series.mockResolvedValue([point]);
        const call = appApi(monitoringRoutes);
        const { status, json } = await call("GET", "/monitoring/series", {
            query: { range: "24h", computeId: "c-1", serverName: "srv-1" },
        });
        expect(status).toBe(200);
        expect(json).toEqual({ points: [point], markers: [] });
        expect(mocks.series).toHaveBeenCalledWith(["c-1"], "24h", "srv-1");
        expect(mocks.markers).not.toHaveBeenCalled();
        expect((await call("GET", "/monitoring/series", { query: { range: "1y" } })).status).toBe(422);
    });

    it("marks the Deployments of the Apps the person may read on the summed history, never on one Server's", async () => {
        mocks.series.mockResolvedValue([point]);
        mocks.markers.mockResolvedValue([{ appId: "a", at: 900, label: "web deployed 0123456", result: "succeeded" }]);
        const summed = await appApi(monitoringRoutes)("GET", "/monitoring/series", { query: { range: "1h" } });
        expect(summed.json).toEqual({
            points: [point],
            markers: [{ at: 900, label: "web deployed 0123456", result: "succeeded" }],
        });
        expect(mocks.markers).toHaveBeenCalledWith(["c-1", "c-2"], "1h", { appIds: undefined });
        const member = await appApi(monitoringRoutes, MEMBER)("GET", "/monitoring/series", { query: { range: "1h" } });
        expect(member.json).toEqual({ points: [point], markers: [] });
        expect(mocks.markers).toHaveBeenLastCalledWith(["c-1", "c-2"], "1h", { appIds: [] });
    });

    it("sums the Servers' usage now, or answers no point while no Compute answers", async () => {
        const at = 5000;
        const usage = (cpuCores: number) => ({
            at,
            servers: new Map([
                [
                    "srv-1",
                    {
                        cpuCores,
                        cpuCapacity: 4,
                        memoryBytes: 1,
                        memoryCapacity: 8,
                        diskUsedBytes: 1,
                        diskCapacity: 10,
                        networkInBytesPerSecond: 0,
                        networkOutBytesPerSecond: 0,
                    },
                ],
            ]),
        });
        mocks.live.mockImplementation(async (id: string) => (id === "c-1" ? usage(1) : usage(2)));
        const call = appApi(monitoringRoutes);
        const { json } = await call("GET", "/monitoring/live");
        expect(json).toMatchObject({ point: { at, cpuCores: 3, cpuCapacity: 8 } });
        mocks.live.mockResolvedValue(undefined);
        expect((await call("GET", "/monitoring/live", { query: { serverName: "srv-1" } })).json).toEqual({
            point: null,
        });
    });

    it("answers no one signed out", async () => {
        expect((await appApi(monitoringRoutes, null)("GET", "/monitoring/servers")).status).toBe(401);
    });
});

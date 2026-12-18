import { createTestApp } from "@/__tests__/app-test.utils";

const mocks = vi.hoisted(() => ({
    projects: vi.fn(),
    computes: vi.fn(),
    computeFor: vi.fn(),
    servers: vi.fn(),
    live: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({ default: { client: { compute: { findMany: mocks.computes } } } }));
vi.mock("../compute/compute.service", () => ({ default: { getComputeForEnvironment: mocks.computeFor } }));
vi.mock("../compute/compute-server.service", () => ({ default: { getServerInfo: mocks.servers } }));
vi.mock("../metrics/usage-sampler.service", () => ({ default: { live: mocks.live } }));
vi.mock("../projects/project.service", () => ({ default: { getAll: mocks.projects } }));

import monitoringService from "./monitoring.service";

function projectApps() {
    const first = createTestApp({ name: "Zebra" });
    const second = createTestApp({ id: "second", name: "Alpha" });
    return [{ ...first.project, apps: [first, second], environments: [first.environment] }];
}

const usage = (cpuCores: number, replicas: number) => ({ cpuCores, memoryBytes: 1024, replicas });

describe("monitoring", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.projects.mockResolvedValue(projectApps());
        mocks.computes.mockResolvedValue([{ id: "compute-1", name: "Primary", status: "READY" }]);
        mocks.computeFor.mockResolvedValue({ id: "compute-1" });
        mocks.servers.mockResolvedValue([
            { cpuMillis: 2000, memoryBytes: 1024 ** 3 },
            { cpuMillis: 6000, memoryBytes: 3 * 1024 ** 3 },
            { cpuMillis: null, memoryBytes: null },
        ]);
        mocks.live.mockResolvedValue({ apps: new Map() });
    });

    it("reads one live sample per Compute, lists every App, and sorts by project then App name", async () => {
        const result = await monitoringService.getMonitoringForAllApps("org-1");
        expect(mocks.live).toHaveBeenCalledExactlyOnceWith("compute-1");
        expect(mocks.servers).toHaveBeenCalledOnce();
        // The sample has no figures for these Apps yet: they read 0 and say they are not measured.
        expect(
            result.map(({ appName, computeName, cpuUsage, measured }) => ({
                appName,
                computeName,
                cpuUsage,
                measured,
            })),
        ).toEqual([
            { appName: "Alpha", computeName: "Primary", cpuUsage: 0, measured: false },
            { appName: "Zebra", computeName: "Primary", cpuUsage: 0, measured: false },
        ]);
    });

    it("takes each App's usage and ready Replicas from the sample, as a share of the Servers' facts", async () => {
        mocks.live.mockResolvedValue({
            apps: new Map([
                ["demo-app", usage(0.75, 2)],
                ["second", usage(0.1, 1)],
            ]),
        });

        const result = await monitoringService.getMonitoringForAllApps("org-1");

        expect(
            result.map(({ appName, measured, cpuUsage, cpuUsagePercent, ramUsageBytes, currentReplicas }) => ({
                appName,
                measured,
                cpuUsage,
                cpuUsagePercent,
                ramUsageBytes,
                currentReplicas,
            })),
        ).toEqual([
            {
                appName: "Alpha",
                measured: true,
                cpuUsage: 0.1,
                cpuUsagePercent: 1.25,
                ramUsageBytes: 1024,
                currentReplicas: 1,
            },
            {
                appName: "Zebra",
                measured: true,
                cpuUsage: 0.75,
                cpuUsagePercent: 9.375,
                ramUsageBytes: 1024,
                currentReplicas: 2,
            },
        ]);
    });

    it("skips the Apps of a Compute whose Agents cannot be read", async () => {
        mocks.live.mockResolvedValue(undefined);
        await expect(monitoringService.getMonitoringForAllApps("org-1")).resolves.toEqual([]);
        expect(mocks.live).toHaveBeenCalledOnce();
    });

    it("answers one App's CPU and memory as shares of its Compute's Servers", async () => {
        mocks.live.mockResolvedValue({ apps: new Map([["demo-app", { cpuCores: 2, memoryBytes: 1024 ** 3 }]]) });
        await expect(monitoringService.getMonitoringForApp("env-1", "demo-app")).resolves.toEqual({
            cpuPercent: 25,
            cpuAbsolutCores: 2,
            ramPercent: 25,
            ramAbsolutBytes: 1024 ** 3,
        });
        expect(mocks.computeFor).toHaveBeenCalledWith("env-1");
    });

    it("answers nothing used for an App the sample does not hold, or a Compute without Servers", async () => {
        mocks.servers.mockResolvedValue([]);
        mocks.live.mockResolvedValue(undefined);
        await expect(monitoringService.getMonitoringForApp("env-1", "demo-app")).resolves.toEqual({
            cpuPercent: 0,
            cpuAbsolutCores: 0,
            ramPercent: 0,
            ramAbsolutBytes: 0,
        });
    });
});

import type { AppMonitoringUsageModel } from "@/shared/model/app-monitoring-usage.model";
import type { ServerMetricPoint } from "@/shared/model/metrics.model";
import type { ServerUsage } from "./monitoring.utils";
import type { VolumeUsage } from "./monitoring-tables.utils";

const GB = 1024 ** 3;

/** A Server's usage now, as getServerUsage answers: 8 cores, 32 GB and 240 GB unless told otherwise. */
export function testServer(name: string, overrides: Partial<ServerUsage> = {}): ServerUsage {
    return {
        name,
        cpuUsage: 2,
        cpuCapacity: 8,
        ramUsage: 8 * GB,
        ramCapacity: 32 * GB,
        diskUsageAbsolut: 60 * GB,
        diskUsageCapacity: 240 * GB,
        computeId: "compute-1",
        computeName: "Falkenstein",
        ...overrides,
    };
}

/** One point of a Server's series, at `at`, a quarter of everything in use. */
export function testPoint(at: number, overrides: Partial<ServerMetricPoint> = {}): ServerMetricPoint {
    return {
        at,
        cpuCores: 2,
        cpuCoresMax: 3,
        cpuCapacity: 8,
        memoryBytes: 8 * GB,
        memoryBytesMax: 9 * GB,
        memoryCapacity: 32 * GB,
        diskUsedBytes: 60 * GB,
        diskCapacity: 240 * GB,
        networkInBytesPerSecond: 1024 ** 2,
        networkOutBytesPerSecond: 2 * 1024 ** 2,
        ...overrides,
    };
}

export function testApp(appId: string, overrides: Partial<AppMonitoringUsageModel> = {}): AppMonitoringUsageModel {
    return {
        computeId: "compute-1",
        computeName: "Falkenstein",
        projectId: "project-1",
        projectName: "Shop",
        environmentId: "env-1",
        environmentName: "production",
        appName: `app-${appId}`,
        appId,
        measured: true,
        cpuUsage: 0.5,
        cpuUsagePercent: 6.25,
        ramUsageBytes: 512 * 1024 ** 2,
        currentReplicas: 2,
        replicas: 2,
        autoscalingEnabled: false,
        autoscalingMinReplicas: 1,
        autoscalingMaxReplicas: 1,
        ...overrides,
    };
}

export function testVolume(volumeId: string, overrides: Partial<VolumeUsage> = {}): VolumeUsage {
    return {
        computeId: "compute-1",
        computeName: "Falkenstein",
        projectId: "project-1",
        projectName: "Shop",
        environmentId: "env-1",
        environmentName: "production",
        appName: "postgres",
        appId: "app-db",
        volumeId,
        mountPath: "/var/lib/postgresql/data",
        usedBytes: 4 * GB,
        capacityBytes: 20 * GB,
        isBaseVolume: true,
        ...overrides,
    };
}

/** A Server as its Compute page lists it: online unless `connected` or `lost` say otherwise. */
export function testComputeServer(name: string, overrides: { connected?: boolean; lost?: boolean } = {}) {
    return {
        name,
        connected: true,
        lost: false,
        forgettable: false,
        os: "ubuntu 26.04",
        architecture: "amd64",
        cpuMillis: 4000,
        memoryBytes: 8 * GB,
        ip: null,
        kernelVersion: null,
        containerdVersion: null,
        runtimeHealthy: true,
        memoryOk: true,
        diskOk: true,
        pidOk: true,
        firewallOk: true,
        schedulable: true,
        roles: ["general" as const],
        ...overrides,
    };
}

/** A Compute page, the read an admin's Status column comes from. */
export function testComputePage(
    compute: { id: string; name: string; status?: string },
    servers: ReturnType<typeof testComputeServer>[] | null,
) {
    return {
        compute: { status: "READY", ...compute },
        servers,
        shortestRoom: null,
        lifecycleNodes: [],
        environmentCount: 0,
        appCount: 0,
        projects: [],
        publicAddresses: [],
        volumes: { count: 0, requestedMb: 0 },
    };
}

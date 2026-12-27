import type { computeContracts } from "@/shared/contracts/app/compute";
import type { Fixture, OrganizationIds } from "./matrix.utils";

export function computeFixtures(ids: OrganizationIds) {
    const compute = { params: { computeId: ids.computeId } };
    const server = { server: "server-1" };
    return {
        listComputes: {},
        createCompute: { body: { name: "Edge" } },
        createServerSetup: { ...compute, body: { roles: ["general", "ingress"] } },
        getServerInstall: { ...compute, body: { setupCode: "FP-CODE" } },
        getCompute: compute,
        listComputeDatabases: compute,
        setServerRoles: { ...compute, body: { ...server, roles: ["general", "ingress"] } },
        getComputeRemoval: compute,
        getComputeDecommission: compute,
        removeCompute: { ...compute, body: { confirmation: "Compute", mode: "UNINSTALL", eraseData: false } },
        retryComputeCleanup: compute,
        removeServer: { ...compute, body: { ...server, eraseData: false } },
        retryServerCleanup: { ...compute, body: server },
        keepServer: { ...compute, body: server },
        forgetServer: { ...compute, body: { ...server, confirmation: "server-1" } },
        getBuildSettings: compute,
        saveBuildSettings: {
            ...compute,
            body: { memoryLimit: 6144, memoryReservation: 1024, cpuLimit: 4000, cpuReservation: 1000 },
        },
        getRegistryStorage: compute,
        setRegistryStorage: { ...compute, body: { registryStorageLocation: "fastploy-storage" } },
        getSystemUpdates: compute,
        saveSystemUpdateSettings: {
            ...compute,
            body: {
                automaticSecurityUpdates: true,
                automaticRestarts: false,
                monthlyUpdates: false,
                restartDay: 0,
                restartHour: 3,
                timeZone: "UTC",
            },
        },
        startSystemUpdate: { ...compute, body: { action: "UPDATE_SECURITY", serverId: null } },
    } satisfies Record<keyof typeof computeContracts, Fixture>;
}

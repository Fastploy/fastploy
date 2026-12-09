import { bind } from "@/api/bind";
import computeStorageUsageService from "@/server/compute/compute-storage-usage.service";
import fastployBackupsService from "@/server/connections/fastploy-backups.service";
import objectStorageConnectionService from "@/server/connections/object-storage-connection.service";
import { storageConnectionContracts } from "@/shared/contracts/v1/storage-connection";

export const storageRoutes = [
    bind(storageConnectionContracts.listStorageConnections, async ({ identity }) => {
        const { organizationId } = identity.session;
        const [connections, computes] = await Promise.all([
            objectStorageConnectionService.getAll(organizationId),
            computeStorageUsageService.forOrganization(organizationId),
        ]);
        const managed = connections.some((connection) => connection.managed);
        const usage = managed ? await fastployBackupsService.usage(organizationId) : undefined;
        return connections.map(({ id, name, managed: fastploy }) => ({
            name,
            kind: fastploy ? ("fastploy" as const) : ("own" as const),
            default: fastploy || (!managed && connections.length === 1),
            ...(fastploy ? { usage } : {}),
            computes: computes
                .filter(({ storageConnectionId }) => storageConnectionId === (fastploy ? null : id))
                .map(({ computeName, imagesBytes, walBytes, measuredAt }) => ({
                    name: computeName,
                    imagesBytes,
                    continuousBackupsBytes: walBytes,
                    measuredAt,
                })),
        }));
    }),
];

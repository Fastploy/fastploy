import dataAccess from "../adapters/db.client";

type Exposure = { port: number; publicPort: number; protocol: string; keepClientAddress: boolean };
export type ExposedApp = {
    id: string;
    environmentId: string;
    environment: { computeId: string };
    publicPorts: Exposure[];
};
type Server = { name: string; computeId: string; address: string; blockedTcpPorts: number[] };
export type ExposureAddress = { url: string; status: string; message: string | null; pending: boolean };

export const blockedPortMessage = (port: number) =>
    `Port ${port} is blocked before it reaches the Server, almost always by the hosting provider's firewall. Open it there.`;

const KEEPS_CLIENT_ADDRESS = "Keeps the client's address, so it answers only on the Servers running a replica.";

/**
 * An exposure that keeps the client's address answers only on entrances running a ready Replica. UDP cannot be scanned.
 */
export function exposureAddresses(
    app: Pick<ExposedApp, "publicPorts">,
    servers: Server[],
    replicaServers: Set<string>,
): ExposureAddress[] {
    return app.publicPorts.flatMap((exposure) => {
        const answering = exposure.keepClientAddress ? servers.filter(({ name }) => replicaServers.has(name)) : servers;
        return answering.map((server) => {
            const blocked = exposure.protocol === "TCP" && server.blockedTcpPorts.includes(exposure.publicPort);
            return {
                url: `${exposure.protocol.toLowerCase()}://${server.address}:${exposure.publicPort}`,
                status: blocked ? "BLOCKED" : "ACTIVE",
                message: blocked
                    ? blockedPortMessage(exposure.publicPort)
                    : exposure.keepClientAddress
                      ? KEEPS_CLIENT_ADDRESS
                      : null,
                pending: false,
            };
        });
    });
}

class ExposureAddressService {
    async forApps(apps: ExposedApp[]): Promise<Map<string, ExposureAddress[]>> {
        const exposed = apps.filter(({ publicPorts }) => publicPorts.length > 0);
        if (!exposed.length) return new Map();
        const nodes = await dataAccess.client.computeNode.findMany({
            where: {
                computeId: { in: [...new Set(exposed.map(({ environment }) => environment.computeId))] },
                entranceAddress: { not: null },
            },
            select: {
                name: true,
                computeId: true,
                entranceAddress: true,
                exposureScan: { select: { blockedTcpPorts: true } },
            },
            orderBy: { name: "asc" },
        });
        const servers = nodes.map(({ exposureScan, entranceAddress, ...node }) => ({
            ...node,
            address: entranceAddress ?? "",
            blockedTcpPorts: exposureScan?.blockedTcpPorts ?? [],
        }));
        const keeping = exposed.filter(({ publicPorts }) => publicPorts.some((e) => e.keepClientAddress));
        const replicas = await replicaServers(keeping.map(({ id }) => id));
        return new Map(
            exposed.map((app) => [
                app.id,
                exposureAddresses(
                    app,
                    servers.filter(({ computeId }) => computeId === app.environment.computeId),
                    replicas.get(app.id) ?? new Set(),
                ),
            ]),
        );
    }
}

async function replicaServers(appIds: string[]): Promise<Map<string, Set<string>>> {
    const byApp = new Map<string, Set<string>>();
    if (!appIds.length) return byApp;
    const replicas = await dataAccess.client.replica.findMany({
        where: { appId: { in: appIds }, role: "APP", ready: true, desiredState: "RUN" },
        select: { appId: true, server: { select: { name: true } } },
    });
    for (const { appId, server } of replicas) byApp.set(appId, (byApp.get(appId) ?? new Set()).add(server.name));
    return byApp;
}

const exposureAddressService = new ExposureAddressService();
export default exposureAddressService;

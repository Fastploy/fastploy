import dataAccess from "../adapters/db.client";

export const CONTAINER_NETWORK = "10.42.0.0/16";

export async function ownAddresses(computeId: string): Promise<string[]> {
    const nodes = await dataAccess.client.computeNode.findMany({
        where: { computeId },
        select: { observedPublicIpv4: true, entranceAddress: true, privateIp: true },
    });
    const servers = nodes.flatMap(({ observedPublicIpv4, entranceAddress, privateIp }) => [
        observedPublicIpv4,
        entranceAddress,
        privateIp,
    ]);
    // Sorted: the firewall's desired state is hashed, and Servers come back from the database in no set order.
    return [CONTAINER_NETWORK, ...[...new Set(servers.filter((address): address is string => !!address))].sort()];
}

/** The Compute's own Apps and Servers can always connect. An empty list stays empty: anyone may connect. */
export function withOwnAddresses(allowed: string[], own: string[]): string[] {
    return allowed.length ? [...new Set([...allowed, ...own])] : allowed;
}

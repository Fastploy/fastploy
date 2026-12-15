import { cloudflareCovers } from "@/shared/model/domain.model";
import dataAccess from "../adapters/db.client";

/** The hostnames of one App that go through Cloudflare's proxy in one zone, and the connection that reaches it. */
export type ProxiedZone = { connectionId: string; zoneId: string; hostnames: string[] };

/**
 * Only hostnames the zone's proxy covers count: Cloudflare proxies the zone's own name and one level below it, so a
 * deeper hostname marked proxied is served straight from the Servers.
 */
export async function proxiedZonesOf(appId: string): Promise<ProxiedZone[]> {
    const appDomains = await dataAccess.client.appDomain.findMany({
        where: {
            appId,
            cloudflareProxied: true,
            domain: { cloudflareZoneId: { not: null }, cloudflareConnectionId: { not: null } },
        },
        select: {
            hostname: true,
            domain: { select: { cloudflareZoneId: true, cloudflareZoneName: true, cloudflareConnectionId: true } },
        },
        orderBy: { hostname: "asc" },
    });
    const zones = new Map<string, ProxiedZone>();
    for (const { hostname, domain } of appDomains) {
        const { cloudflareZoneId: zoneId, cloudflareConnectionId: connectionId } = domain ?? {};
        if (!zoneId || !connectionId || !cloudflareCovers(hostname, domain?.cloudflareZoneName)) continue;
        const key = `${connectionId}/${zoneId}`;
        const zone = zones.get(key) ?? { connectionId, zoneId, hostnames: [] };
        if (!zone.hostnames.includes(hostname)) zone.hostnames.push(hostname);
        zones.set(key, zone);
    }
    return [...zones.values()];
}

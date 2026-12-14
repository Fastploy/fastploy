import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";

/**
 * An entrance must have the Web traffic role, be active and connected, have applied a proxy document, and the outside
 * probe must last have reached it on TCP 80 and 443. A Server closed to Replicas is left out while another passes, so
 * traffic leaves it first.
 */

/** How long a resolver may still send visitors to an address DNS no longer lists: the 60 s TTL and a 30 s margin. */
export const DNS_FORGET_MS = 90_000;

export const NO_ENTRANCE_MESSAGE =
    "No Server of this Compute serves web traffic yet. A Server with the Web traffic role does once it answers on ports 80 and 443 from the internet.";

export async function entranceAddresses(computeId: string): Promise<string[]> {
    const addresses = await listedAddresses(computeId);
    if (addresses.length === 0) throw new ServiceException(NO_ENTRANCE_MESSAGE);
    return addresses;
}

/** Empty once the last Server with the Web traffic role is forgotten, and before the first one passes. */
export async function listedAddresses(computeId: string): Promise<string[]> {
    const { entranceAddresses } = await dataAccess.client.compute.findUniqueOrThrow({
        where: { id: computeId },
        select: { entranceAddresses: true },
    });
    return entranceAddresses;
}

export interface EntranceCandidate {
    id: string;
    roles: readonly string[];
    status: string;
    schedulable: boolean;
    connected: boolean;
    proxyApplied: boolean;
    probe: { address: string; tcp80: boolean; tcp443: boolean } | null;
}

type Entrance = { id: string; address: string };

type Passing = EntranceCandidate & { probe: NonNullable<EntranceCandidate["probe"]> };

function passes(server: EntranceCandidate): server is Passing {
    return (
        server.roles.includes("ingress") &&
        server.status === "ACTIVE" &&
        server.connected &&
        server.proxyApplied &&
        !!server.probe?.tcp80 &&
        server.probe.tcp443
    );
}

export function chooseEntrances(servers: readonly EntranceCandidate[]): Entrance[] {
    const passing = servers.filter(passes);
    const open = passing.filter(({ schedulable }) => schedulable);
    return (open.length > 0 ? open : passing)
        .map(({ id, probe }) => ({ id, address: probe.address }))
        .sort((a, b) => a.address.localeCompare(b.address, "en", { numeric: true }) || a.id.localeCompare(b.id));
}

export function addressesOf(entrances: readonly Entrance[]): string[] {
    return [...new Set(entrances.map(({ address }) => address))];
}

export type DnsListing = { entranceAddress: string | null; entranceLeftAt: Date | null };

export function outOfDns(server: DnsListing, now: Date): boolean {
    if (server.entranceAddress !== null) return false;
    return !server.entranceLeftAt || now.getTime() - server.entranceLeftAt.getTime() >= DNS_FORGET_MS;
}

/** Also after losing the Web traffic role, until resolvers forgot it, so a visitor DNS still sends there is served. */
export function servesWebTraffic(server: DnsListing & { roles: readonly string[] }, now: Date): boolean {
    return server.roles.includes("ingress") || !outOfDns(server, now);
}

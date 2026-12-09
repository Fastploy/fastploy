import type { DnsAnswer } from "@/shared/model/domain.model";
import domainDns from "../adapters/domain-dns.adapter";
import { isCloudflareAddress } from "../utils/cloudflare-ips.utils";

/**
 * PROXIED: a Cloudflare zone answers and hides the Compute address on purpose, so it counts as connected. PROPAGATING:
 * the zone's own nameservers already hold the expected CNAME, which public DNS does not show yet.
 */
type DnsTargetState = "DIRECT" | "PROXIED" | "MISSING" | "MISMATCH" | "PROPAGATING";

/** `found`: the CNAME when there is one, otherwise the addresses. */
export type DnsTarget = { state: DnsTargetState; found: DnsAnswer[] };

/**
 * With `expectedCname`, a name that misses is also looked up at its zone's own nameservers, since public resolvers
 * remember a missing name for a while.
 */
export async function resolveDnsTarget(
    hostname: string,
    targets: string[],
    expectedCname?: string,
): Promise<DnsTarget> {
    const { ipv4, ipv6 } = await domainDns.addresses(hostname);
    const addresses: DnsAnswer[] = [
        ...ipv4.map((value) => ({ type: "A" as const, value })),
        ...ipv6.map((value) => ({ type: "AAAA" as const, value })),
    ];
    const expected = new Set(targets);
    if (addresses.length > 0 && ipv6.length === 0 && ipv4.every((address) => expected.has(address)))
        return { state: "DIRECT", found: addresses };
    if (addresses.length > 0 && (await everyCloudflareAddress([...ipv4, ...ipv6])))
        return { state: "PROXIED", found: addresses };
    const [cnames, authoritative] = await Promise.all([
        domainDns.cnames(hostname),
        expectedCname ? domainDns.authoritativeCnames(hostname) : undefined,
    ]);
    const found = cnames.length > 0 ? cnames.map((value) => ({ type: "CNAME" as const, value })) : addresses;
    if (expectedCname && authoritative?.includes(expectedCname)) return { state: "PROPAGATING", found };
    const elsewhere = addresses.length > 0 || cnames.some((name) => name !== expectedCname);
    return { state: elsewhere ? "MISMATCH" : "MISSING", found };
}

async function everyCloudflareAddress(addresses: string[]) {
    return (await Promise.all(addresses.map((address) => isCloudflareAddress(address)))).every(Boolean);
}

export function reachesCompute(state: DnsTargetState): boolean {
    return state === "DIRECT" || state === "PROXIED";
}

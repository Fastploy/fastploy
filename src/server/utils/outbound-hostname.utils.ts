import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { ServiceException } from "@/shared/model/service.exception.model";

type ResolvedAddress = { address: string; family: number };
type Resolver = (hostname: string, options: { all: true; verbatim: true }) => Promise<ResolvedAddress[]>;

/**
 * Only a customer's own Compute contacts these, such as Container Registries: private networks are allowed, loopback,
 * link-local and multicast refused. Hosts the control plane contacts use the stricter checks below.
 */
export async function assertSafeOutboundHostname(hostname: string, resolve: Resolver = lookup): Promise<void> {
    const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!normalized || normalized === "localhost" || normalized.endsWith(".localhost")) {
        throw new ServiceException("This endpoint resolves to a blocked address.");
    }

    const addresses = isIP(normalized)
        ? [{ address: normalized, family: isIP(normalized) }]
        : await resolve(normalized, { all: true, verbatim: true });
    if (addresses.length === 0 || addresses.some(({ address }) => isBlockedAddress(address))) {
        throw new ServiceException("This endpoint resolves to a blocked address.");
    }
}

function isBlockedAddress(address: string): boolean {
    const normalized = address.toLowerCase();
    if (normalized === "::" || normalized === "::1" || normalized.startsWith("fe8") || normalized.startsWith("fe9")) {
        return true;
    }
    if (normalized.startsWith("fea") || normalized.startsWith("feb") || normalized.startsWith("ff")) return true;
    if (normalized.startsWith("::ffff:")) return isBlockedAddress(normalized.substring("::ffff:".length));
    if (isIP(normalized) !== 4) return false;

    const [first, second] = normalized.split(".").map(Number);
    return first === 0 || first === 127 || (first === 169 && second === 254) || first >= 224;
}

/**
 * IPv4 outside the public internet: "this network", private networks (RFC 1918), CGNAT and Tailscale,
 * loopback, link-local with cloud metadata, IETF protocol, documentation, 6to4 relay and benchmarking
 * ranges, multicast, reserved and broadcast. IPv6 is public only inside global unicast (2000::/3), less its
 * IETF (Teredo), 6to4 and documentation ranges; that leaves out unspecified, loopback, IPv4-mapped and
 * -compatible, NAT64, unique-local, link-local, site-local and multicast addresses.
 */
const nonPublic = new BlockList();
for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 3],
] as const) {
    nonPublic.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
] as const) {
    nonPublic.addSubnet(network, prefix, "ipv6");
}
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

/** Never one of the control plane's own networks. */
export function isPublicAddress(address: string): boolean {
    const family = isIP(address);
    if (family === 4) return !nonPublic.check(address, "ipv4");
    return family === 6 && globalUnicast.check(address, "ipv6") && !nonPublic.check(address, "ipv6");
}

/**
 * Judged by name alone. Parse URLs with `new URL` first; it turns decimal, octal and hexadecimal IPv4 forms into dotted
 * ones.
 */
export function assertPublicHostname(hostname: string): void {
    const host = hostname
        .replace(/^\[|\]$/g, "")
        .replace(/\.$/, "")
        .toLowerCase();
    const labels = host.split(".");
    const refused = isIP(host)
        ? !isPublicAddress(host)
        : labels.length < 2 || labels.includes("") || labels.at(-1) === "localhost";
    if (refused) throw new ServiceException(`${hostname} is not a public internet address.`);
}

/** Refused when any of them is outside the public internet. */
export async function resolvePublicAddresses(hostname: string, options: LookupOptions = {}): Promise<LookupAddress[]> {
    assertPublicHostname(hostname);
    const host = hostname.replace(/^\[|\]$/g, "");
    const family = isIP(host);
    const addresses = family ? [{ address: host, family }] : await lookup(host, { ...options, all: true });
    if (addresses.length === 0) throw new ServiceException(`${hostname} does not resolve to an address.`);
    for (const { address } of addresses) {
        if (!isPublicAddress(address)) {
            throw new ServiceException(`${hostname} resolves to ${address}, which is not a public internet address.`);
        }
    }
    return addresses;
}

/**
 * Resolves once, refuses any non-public answer, and hands the socket only the checked addresses, so DNS rebinding
 * cannot send the connection inside. Sockets skip `lookup` for IP literals: check those with `assertPublicHostname`.
 */
export const publicAddressLookup: LookupFunction = (hostname, options, callback) => {
    resolvePublicAddresses(hostname, options).then(
        (addresses) =>
            options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family),
        (error: Error) => callback(error, ""),
    );
};

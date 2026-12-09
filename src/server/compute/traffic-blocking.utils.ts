import { BlockList, isIP } from "node:net";
import type { CloudflareOnlyImpact } from "@/shared/model/traffic-blocking.model";

export const PRIVATE_RANGES = [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "::/127",
    "fc00::/7",
    "fe80::/10",
];

const privateList = new BlockList();
for (const range of PRIVATE_RANGES) {
    const [address, prefix] = range.split("/") as [string, string];
    privateList.addSubnet(address, Number(prefix), isIP(address) === 4 ? "ipv4" : "ipv6");
}

/** So one entry never blocks a large part of the internet. */
const MIN_PREFIX = { 4: 8, 6: 16 } as const;

function groupsOf(address: string, family: 4 | 6): number[] {
    if (family === 4) return address.split(".").map(Number);
    const hostname = new URL(`http://[${address}]`).hostname.slice(1, -1);
    const [head = "", tail = ""] = hostname.split("::");
    const parts = (part: string) => (part ? part.split(":") : []);
    const zeros = Array<string>(8 - parts(head).length - parts(tail).length).fill("0");
    const all = hostname.includes("::") ? [...parts(head), ...zeros, ...parts(tail)] : parts(hostname);
    return all.map((group) => Number.parseInt(group, 16));
}

/** Written the way Node and nft print it. */
function networkOf(address: string, family: 4 | 6, prefix: number): string {
    const width = family === 4 ? 8 : 16;
    const groups = groupsOf(address, family).map((group, index) => {
        const kept = Math.min(width, Math.max(0, prefix - index * width));
        return group & (((1 << width) - 1) ^ ((1 << (width - kept)) - 1));
    });
    if (family === 4) return groups.join(".");
    return new URL(`http://[${groups.map((group) => group.toString(16)).join(":")}]`).hostname.slice(1, -1);
}

type NormalizedAddress = { address: string } | { error: string };

/** Written one way, so the same block cannot be added twice. */
export function normalizeBlockedAddress(input: string): NormalizedAddress {
    const [address = "", prefixText] = input.trim().split("/");
    const family = isIP(address);
    if (family !== 4 && family !== 6) return { error: "Enter an IP address or a range such as 203.0.113.0/24." };
    const bits = family === 4 ? 32 : 128;
    const prefix = prefixText === undefined ? bits : Number(prefixText);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return { error: "That prefix length is not valid." };
    if (prefix < MIN_PREFIX[family]) {
        return { error: `A range can be at most /${MIN_PREFIX[family]}; block countries for larger areas.` };
    }
    const text = networkOf(address, family, prefix);
    if (privateList.check(text, family === 4 ? "ipv4" : "ipv6")) {
        return { error: "Private, loopback and link-local addresses are never blocked." };
    }
    return { address: prefix === bits ? text : `${text}/${prefix}` };
}

export function isAddressBlocked(address: string | null, blocked: string[]) {
    const family = address ? isIP(address) : 0;
    if (!address || family === 0) return false;
    const list = new BlockList();
    for (const entry of blocked) {
        const [network = "", prefix] = entry.split("/");
        const type = isIP(network) === 4 ? "ipv4" : "ipv6";
        if (prefix === undefined) list.addAddress(network, type);
        else list.addSubnet(network, Number(prefix), type);
    }
    return list.check(address, family === 4 ? "ipv4" : "ipv6");
}

export function cloudflareOnlyImpact(
    domains: {
        hostname: string;
        domainId: string | null;
        cloudflareProxied: boolean;
        environmentId: string;
        environmentType: string;
    }[],
): CloudflareOnlyImpact {
    const unique = (values: string[]) => [...new Set(values)].sort();
    return {
        generatedDomains: unique(
            domains.filter((appDomain) => !appDomain.domainId).map((appDomain) => appDomain.hostname),
        ),
        unproxiedHostnames: unique(
            domains
                .filter((appDomain) => appDomain.domainId && !appDomain.cloudflareProxied)
                .map((appDomain) => appDomain.hostname),
        ),
        environmentPreviews: new Set(
            domains
                .filter((appDomain) => appDomain.environmentType === "PREVIEW")
                .map((appDomain) => appDomain.environmentId),
        ).size,
    };
}

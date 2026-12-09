import { BlockList, isIP } from "node:net";

const privateAddresses = new BlockList();
for (const [address, prefix] of [
    ["10.0.0.0", 8],
    ["127.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
] as const)
    privateAddresses.addSubnet(address, prefix, "ipv4");
privateAddresses.addAddress("::1", "ipv6");
privateAddresses.addSubnet("fc00::", 7, "ipv6");

/**
 * Every request to it carries the gateway key, so only a plain `http://` host on a private address or name is accepted.
 */
export function privateGatewayUrl(raw: string): string | undefined {
    const url = URL.parse(raw);
    if (!url) return undefined;
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const ipVersion = isIP(host);
    const privateHost =
        host === "localhost" ||
        host.endsWith(".internal") ||
        host === "fastploy-agent-gateway" ||
        (ipVersion !== 0 && privateAddresses.check(host, ipVersion === 6 ? "ipv6" : "ipv4"));
    const bare = url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash;
    if (url.protocol !== "http:" || !privateHost || !bare) {
        return undefined;
    }
    return url.toString().replace(/\/$/, "");
}

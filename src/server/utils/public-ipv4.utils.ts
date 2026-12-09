import { BlockList, isIP } from "node:net";

const nonPublicIpv4 = new BlockList();
for (const [address, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["127.0.0.0", 8],
    ["224.0.0.0", 3],
    ["100.64.0.0", 10],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
] as const)
    nonPublicIpv4.addSubnet(address, prefix, "ipv4");

/** Not private, shared, reserved or documentation. */
export function isPublicIpv4(value: string): boolean {
    return isIP(value) === 4 && !nonPublicIpv4.check(value, "ipv4");
}

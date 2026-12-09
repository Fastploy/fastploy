import { describe, expect, it } from "vitest";
import { isProbeable, parseAllowed } from "./reachability-address.utils";

describe("the outside probe's address filter", () => {
    it.each([
        "8.8.8.8",
        "1.1.1.1",
        "51.83.12.7",
        "100.63.255.255",
        "100.128.0.0",
        "172.15.255.255",
        "172.32.0.0",
        "198.17.255.255",
        "198.20.0.0",
        "223.255.255.255",
    ])("probes the global unicast address %s", (address) => {
        expect(isProbeable(address)).toBe(true);
    });

    it.each([
        ["RFC 1918", "10.0.0.1"],
        ["RFC 1918", "172.16.0.1"],
        ["RFC 1918", "172.31.255.255"],
        ["RFC 1918", "192.168.1.20"],
        ["carrier-grade NAT", "100.64.10.5"],
        ["carrier-grade NAT", "100.127.255.255"],
        ["loopback", "127.0.0.1"],
        ["link-local", "169.254.169.254"],
        ["this network", "0.0.0.0"],
        ["benchmarking", "198.18.0.5"],
        ["benchmarking", "198.19.255.255"],
        ["protocol assignments", "192.0.0.8"],
        ["TEST-NET-1", "192.0.2.1"],
        ["TEST-NET-2", "198.51.100.7"],
        ["TEST-NET-3", "203.0.113.5"],
        ["6to4 anycast", "192.88.99.1"],
        ["multicast", "224.0.0.1"],
        ["multicast", "239.255.255.250"],
        ["reserved", "240.0.0.1"],
        ["broadcast", "255.255.255.255"],
        ["IPv6", "2001:db8::1"],
        ["IPv6", "2606:4700::1111"],
        ["IPv4-mapped IPv6", "::ffff:8.8.8.8"],
        ["not an address", "example.com"],
        ["not an address", ""],
        ["a CIDR", "8.8.8.8/32"],
    ])("never probes %s (%s)", (_kind, address) => {
        expect(isProbeable(address)).toBe(false);
    });

    it("re-opens only the ranges FP_REACHABILITY_ALLOW names", () => {
        const allowed = parseAllowed("198.18.0.0/15, bogus, 10.0.0.0/99,192.0.2.0/24");
        expect([...allowed.rules].sort()).toEqual(["Subnet: IPv4 192.0.2.0/24", "Subnet: IPv4 198.18.0.0/15"]);
        expect(isProbeable("198.18.0.5", allowed)).toBe(true);
        expect(isProbeable("192.0.2.9", allowed)).toBe(true);
        expect(isProbeable("192.168.1.1", allowed)).toBe(false);
        expect(isProbeable("2001:db8::1", allowed)).toBe(false);
        expect(parseAllowed(undefined).rules).toEqual([]);
    });
});

import {
    firewallRuleFormZodModel,
    isFirewallSource,
    overlapsFastployPorts,
    parsePorts,
    visitorFirewallSource,
} from "./compute-lockdown.model";

describe("firewall rule input", () => {
    it("reads a port or a range and refuses anything outside 1 to 65535", () => {
        expect(parsePorts("5432")).toEqual([5432, 5432]);
        expect(parsePorts(" 30000-30100 ")).toEqual([30000, 30100]);
        for (const value of ["", "0", "65536", "9-8", "80,443", "ssh", "1-2-3", "123456"]) {
            expect(parsePorts(value), value).toBeUndefined();
        }
    });

    it("accepts IPv4 and IPv6 addresses and ranges", () => {
        for (const value of ["203.0.113.7", "198.51.100.0/24", "0.0.0.0/0", "2001:db8::1", "2001:db8::/32", "::/0"]) {
            expect(isFirewallSource(value), value).toBe(true);
        }
        for (const value of [
            "256.1.1.1",
            "1.2.3",
            "1.2.3.4/33",
            "2001:db8::/129",
            "1.2.3.4/24/1",
            "1.2.3.4/x",
            "example.com",
            "::g",
            "1.2.3.4; drop",
        ]) {
            expect(isFirewallSource(value), value).toBe(false);
        }
    });

    it("keeps the ports Fastploy opens itself for their protocol only", () => {
        expect(overlapsFastployPorts("TCP", [1, 100])).toBe(true);
        expect(overlapsFastployPorts("TCP", [443, 443])).toBe(true);
        expect(overlapsFastployPorts("TCP", [51820, 51820])).toBe(false);
        expect(overlapsFastployPorts("UDP", [443, 443])).toBe(false);
        expect(overlapsFastployPorts("UDP", [10000, 65535])).toBe(false);
        expect(overlapsFastployPorts("TCP", [6443, 6443])).toBe(false);
    });

    it("explains each field that is wrong", () => {
        const errors = (input: object) =>
            firewallRuleFormZodModel
                .safeParse({ protocol: "TCP", keepOpen: "ALWAYS", ...input })
                .error?.issues.map(({ path, message }) => [path.join("."), message]);
        expect(errors({ ports: "5432", source: "203.0.113.0/24", nodeId: "", description: "Office" })).toBeUndefined();
        expect(errors({ ports: "70000" })).toEqual([
            ["ports", "Enter a port from 1 to 65535, or a range such as 30000-30100."],
        ]);
        expect(errors({ ports: "443" })).toEqual([["ports", "Fastploy reserves this port."]]);
        expect(errors({ ports: "22", source: "everyone" })).toEqual([
            ["source", "Enter an IP address or a range such as 203.0.113.0/24, or leave it empty for anyone."],
        ]);
        expect(errors({ ports: " " })?.[0][0]).toBe("ports");
        expect(errors({ ports: "22", keepOpen: "MONTH" })?.[0][0]).toBe("keepOpen");
    });

    it("turns the visitor's address into a source for one address, refusing anything else", () => {
        expect(visitorFirewallSource("203.0.113.7")).toBe("203.0.113.7");
        expect(visitorFirewallSource(" 2001:db8::7 ")).toBe("2001:db8::7");
        // An IPv4 visitor on an IPv6 socket.
        expect(visitorFirewallSource("::ffff:203.0.113.7")).toBe("203.0.113.7");
        // Plain IPv6 that only starts like one stays as it is.
        expect(visitorFirewallSource("::ffff:a")).toBe("::ffff:a");
        for (const value of [undefined, "", "unknown", "203.0.113.0/24", "203.0.113.7, 198.51.100.1"]) {
            expect(visitorFirewallSource(value), String(value)).toBeUndefined();
        }
    });
});

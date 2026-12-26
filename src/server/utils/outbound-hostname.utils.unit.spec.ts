import { request } from "node:https";
import { createServer, isIP, type Server } from "node:net";
import * as fc from "fast-check";

const dnsLookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));

import {
    assertPublicHostname,
    assertSafeOutboundHostname,
    isPublicAddress,
    publicAddressLookup,
    resolvePublicAddresses,
} from "./outbound-hostname.utils";

const resolveTo = (...addresses: string[]) =>
    vi.fn().mockResolvedValue(addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
const answer = (...addresses: string[]) =>
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

beforeEach(() => vi.clearAllMocks());

describe("assertSafeOutboundHostname", () => {
    it.each(["127.0.0.1", "169.254.169.254", "::1", "fe80::1"])("blocks %s", async (address) => {
        await expect(assertSafeOutboundHostname(address, resolveTo())).rejects.toThrow("blocked address");
    });

    it("blocks hostnames when any DNS answer is unsafe", async () => {
        await expect(
            assertSafeOutboundHostname("storage.example.com", resolveTo("192.168.1.10", "127.0.0.1")),
        ).rejects.toThrow("blocked address");
    });

    it.each(["10.0.0.5", "172.20.0.5", "192.168.1.5", "203.0.113.10"])(
        "allows private and public registry address %s",
        async (address) => {
            await expect(assertSafeOutboundHostname(address, resolveTo())).resolves.toBeUndefined();
        },
    );
});

describe("isPublicAddress", () => {
    it.each([
        ["this network", ["0.0.0.0", "0.255.255.255"]],
        ["private networks", ["10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1"]],
        ["CGNAT and Tailscale", ["100.64.0.1", "100.100.100.100", "100.127.255.255"]],
        ["loopback", ["127.0.0.1", "127.255.255.254"]],
        ["link-local and cloud metadata", ["169.254.0.1", "169.254.169.254"]],
        ["IETF and 6to4 relay", ["192.0.0.1", "192.88.99.1"]],
        [
            "documentation and benchmarking",
            ["192.0.2.1", "198.51.100.1", "203.0.113.1", "198.18.0.1", "198.19.255.255"],
        ],
        ["multicast, reserved and broadcast", ["224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255"]],
    ])("refuses IPv4 %s", (_, addresses) => {
        for (const address of addresses) expect(isPublicAddress(address), address).toBe(false);
    });

    it.each([
        ["unspecified and loopback", ["::", "::1", "0:0:0:0:0:0:0:1"]],
        ["IPv4-mapped", ["::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:a00:1", "::ffff:8.8.8.8"]],
        ["IPv4-compatible", ["::127.0.0.1", "::7f00:1", "::a9fe:a9fe"]],
        ["NAT64 and discard", ["64:ff9b::a00:1", "64:ff9b:1::1", "100::1"]],
        ["unique-local", ["fc00::1", "fd12:3456:789a::1"]],
        ["link-local and site-local", ["fe80::1", "febf::1", "fec0::1"]],
        ["multicast", ["ff02::1", "ff05::1:3"]],
        ["Teredo, 6to4 and documentation", ["2001::1", "2001:1ff::1", "2002:7f00:1::1", "2001:db8::1", "3fff::1"]],
    ])("refuses IPv6 %s", (_, addresses) => {
        for (const address of addresses) expect(isPublicAddress(address), address).toBe(false);
    });

    it.each([
        "1.1.1.1",
        "8.8.8.8",
        "9.255.255.255",
        "11.0.0.0",
        "100.63.255.255",
        "100.128.0.0",
        "126.255.255.255",
        "128.0.0.0",
        "169.253.255.255",
        "169.255.0.0",
        "172.15.255.255",
        "172.32.0.0",
        "192.167.255.255",
        "192.169.0.0",
        "198.17.255.255",
        "198.20.0.0",
        "203.0.114.1",
        "223.255.255.255",
        "2001:200::1",
        "2001:4860:4860::8888",
        "2606:4700:4700::1111",
        "2a00:1450:4001::200e",
    ])("allows public address %s", (address) => {
        expect(isPublicAddress(address)).toBe(true);
    });

    it.each(["", "example.com", "127.1", "0x7f000001"])("refuses %j, which is not an IP address", (value) => {
        expect(isPublicAddress(value)).toBe(false);
    });
});

describe("assertPublicHostname", () => {
    it.each([
        "localhost",
        "LOCALHOST",
        "localhost.",
        "api.localhost",
        "intranet",
        "intranet.",
        "a..example.com",
        "10.0.0.1",
        "[::1]",
        "[fd00::1]",
    ])("refuses %s", (host) => {
        expect(() => assertPublicHostname(host)).toThrow(`${host} is not a public internet address.`);
    });

    it.each([
        ["decimal", "https://2130706433/"],
        ["octal", "https://0177.0.0.1/"],
        ["hexadecimal", "https://0x7f.0.0.1/"],
        ["shortened", "https://127.1/"],
        ["mixed", "https://0x7f.1/"],
        ["IPv4-mapped IPv6", "https://[::ffff:127.0.0.1]/"],
        ["IPv4-compatible IPv6", "https://[::169.254.169.254]/"],
        ["private decimal", "https://167772161/"],
    ])("refuses %s IPv4 forms the URL parser accepts", (_, url) => {
        expect(() => assertPublicHostname(new URL(url).hostname)).toThrow("is not a public internet address.");
    });

    it.each(["hooks.slack.com", "hooks.slack.com.", "8.8.8.8", "[2606:4700:4700::1111]"])("allows %s", (host) => {
        expect(() => assertPublicHostname(host)).not.toThrow();
    });
});

describe("resolvePublicAddresses", () => {
    it("returns every address when all of them are public", async () => {
        dnsLookup.mockResolvedValue(answer("140.82.112.3", "2606:50c0:8000::153"));
        await expect(resolvePublicAddresses("github.com", { family: 0 })).resolves.toEqual(
            answer("140.82.112.3", "2606:50c0:8000::153"),
        );
        expect(dnsLookup).toHaveBeenCalledWith("github.com", { family: 0, all: true });
    });

    it("refuses a host when any answer is outside the public internet", async () => {
        dnsLookup.mockResolvedValue(answer("140.82.112.3", "fd00::5"));
        await expect(resolvePublicAddresses("mixed.example.com")).rejects.toThrow(
            "mixed.example.com resolves to fd00::5, which is not a public internet address.",
        );
    });

    it("refuses a host without addresses", async () => {
        dnsLookup.mockResolvedValue([]);
        await expect(resolvePublicAddresses("empty.example.com")).rejects.toThrow(
            "empty.example.com does not resolve to an address.",
        );
    });

    it("takes a public IP literal as is and refuses names without looking them up", async () => {
        await expect(resolvePublicAddresses("[2606:4700:4700::1111]")).resolves.toEqual(answer("2606:4700:4700::1111"));
        await expect(resolvePublicAddresses("metadata")).rejects.toThrow("metadata is not a public internet address.");
        expect(dnsLookup).not.toHaveBeenCalled();
    });
});

describe("publicAddressLookup", () => {
    const lookupWith = (hostname: string, all: boolean) =>
        new Promise<unknown[]>((resolve) =>
            publicAddressLookup(hostname, { all }, (...result: unknown[]) => resolve(result)),
        );

    it("hands the socket only the addresses it checked", async () => {
        dnsLookup.mockResolvedValue(answer("140.82.112.3", "140.82.112.4"));
        await expect(lookupWith("github.com", true)).resolves.toEqual([null, answer("140.82.112.3", "140.82.112.4")]);
        await expect(lookupWith("github.com", false)).resolves.toEqual([null, "140.82.112.3", 4]);
    });

    it("fails the lookup when an answer is not public", async () => {
        dnsLookup.mockResolvedValue(answer("127.0.0.1"));
        const [error] = await lookupWith("rebind.example.com", true);
        expect((error as Error).message).toBe(
            "rebind.example.com resolves to 127.0.0.1, which is not a public internet address.",
        );
    });

    describe("against DNS rebinding", () => {
        let server: Server;
        let connections = 0;
        beforeEach(async () => {
            connections = 0;
            server = createServer((socket) => {
                connections++;
                socket.destroy();
            });
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        });
        afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

        it("checks the answer the connection uses, not an earlier one", async () => {
            // A public answer for the check, then the control plane's loopback for the connection.
            dnsLookup.mockResolvedValueOnce(answer("93.184.216.34")).mockResolvedValue(answer("127.0.0.1"));
            await expect(resolvePublicAddresses("rebind.example.com")).resolves.toEqual(answer("93.184.216.34"));

            const port = (server.address() as { port: number }).port;
            const error = await new Promise<Error>((resolve) =>
                request({ host: "rebind.example.com", port, agent: false, lookup: publicAddressLookup })
                    .on("error", resolve)
                    .end(),
            );

            expect(error.message).toBe(
                "rebind.example.com resolves to 127.0.0.1, which is not a public internet address.",
            );
            expect(dnsLookup).toHaveBeenCalledTimes(2);
            expect(connections).toBe(0);
        });
    });
});

describe("assertPublicHostname properties", () => {
    const host = fc.oneof(fc.domain(), fc.ipV4(), fc.ipV6(), fc.ipV4Extended(), fc.string(), fc.constant("localhost"));

    it("refuses an IP literal exactly when it is not public, and anything else only with its message", async () => {
        await fc.assert(
            fc.property(host, fc.boolean(), (name, bracketed) => {
                const written = bracketed && isIP(name) === 6 ? `[${name}]` : name;
                let refused: unknown;
                try {
                    assertPublicHostname(written);
                } catch (error) {
                    refused = error;
                }
                if (refused) expect((refused as Error).message).toBe(`${written} is not a public internet address.`);
                if (isIP(name)) expect(refused === undefined).toBe(isPublicAddress(name));
            }),
        );
    });
});

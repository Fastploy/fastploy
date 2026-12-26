import * as fc from "fast-check";
import { isPublicAddress } from "./outbound-hostname.utils";
import { isPublicIpv4 } from "./public-ipv4.utils";

describe("isPublicIpv4", () => {
    it.each(["10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "172.16.0.1", "192.168.1.1", "198.51.100.1", "::1"])(
        "rejects non-public address %s",
        (address) => expect(isPublicIpv4(address)).toBe(false),
    );

    it.each(["1.1.1.1", "8.8.8.8", "144.91.94.213", "198.51.1.1"])("accepts public address %s", (address) =>
        expect(isPublicIpv4(address)).toBe(true),
    );
});

describe("agreement with the address ranges", () => {
    /** The non-public ranges as numbers: network and prefix length, from the IANA special-purpose registry. */
    const NON_PUBLIC: Array<[string, number]> = [
        ["0.0.0.0", 8],
        ["10.0.0.0", 8],
        ["100.64.0.0", 10],
        ["127.0.0.0", 8],
        ["169.254.0.0", 16],
        ["172.16.0.0", 12],
        ["192.0.0.0", 24],
        ["192.0.2.0", 24],
        ["192.168.0.0", 16],
        ["198.18.0.0", 15],
        ["198.51.100.0", 24],
        ["203.0.113.0", 24],
        ["224.0.0.0", 3],
    ];
    const toNumber = (address: string) => address.split(".").reduce((total, octet) => total * 256 + Number(octet), 0);
    const toAddress = (value: number) => [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
    const inRange = (value: number, [network, prefix]: [string, number]) =>
        Math.floor(value / 2 ** (32 - prefix)) === Math.floor(toNumber(network) / 2 ** (32 - prefix));
    /** Addresses at and around every range's edges, where an off-by-one would show, and anywhere else. */
    const address = fc.oneof(
        fc.integer({ min: 0, max: 2 ** 32 - 1 }),
        fc
            .tuple(fc.constantFrom(...NON_PUBLIC), fc.boolean(), fc.integer({ min: -2, max: 2 }))
            .map(([[network, prefix], end, offset]) => {
                const start = toNumber(network) + (end ? 2 ** (32 - prefix) - 1 : 0);
                return Math.min(2 ** 32 - 1, Math.max(0, start + offset));
            }),
    );

    it("calls an IPv4 address public exactly when no non-public range holds it", async () => {
        await fc.assert(
            fc.property(address, (value) => {
                const expected = !NON_PUBLIC.some((range) => inRange(value, range));
                expect(isPublicIpv4(toAddress(value))).toBe(expected);
                // The outbound check also refuses the 6to4 relay range, which no Server is given.
                expect(isPublicAddress(toAddress(value))).toBe(expected && !inRange(value, ["192.88.99.0", 24]));
            }),
        );
    });

    it("refuses anything that is not a dotted IPv4 address without throwing", async () => {
        await fc.assert(
            fc.property(
                fc.string().filter((text) => !/^\d{1,3}(\.\d{1,3}){3}$/.test(text)),
                (text) => {
                    expect(isPublicIpv4(text)).toBe(false);
                },
            ),
        );
    });
});

const mocks = vi.hoisted(() => ({ nodes: vi.fn(), replicas: vi.fn() }));
vi.mock("../adapters/db.client", () => ({
    default: { client: { computeNode: { findMany: mocks.nodes }, replica: { findMany: mocks.replicas } } },
}));

import exposureAddressService, { blockedPortMessage, exposureAddresses } from "./exposure-address.service";

const exposure = (protocol: string, keepClientAddress = false, publicPort = 30881) => ({
    port: publicPort,
    publicPort,
    protocol,
    keepClientAddress,
});
const servers = [
    { name: "a", computeId: "compute-1", address: "198.51.100.1", blockedTcpPorts: [30881] },
    { name: "b", computeId: "compute-1", address: "198.51.100.2", blockedTcpPorts: [] },
];
const live = (url: string, message: string | null = null) => ({ url, status: "ACTIVE", message, pending: false });

beforeEach(() => {
    vi.clearAllMocks();
});

describe("exposureAddresses", () => {
    it("lists each exposure on every Server, and marks a TCP port the outside scan found dropped", () => {
        expect(exposureAddresses({ publicPorts: [exposure("TCP"), exposure("UDP")] }, servers, new Set())).toEqual([
            {
                url: "tcp://198.51.100.1:30881",
                status: "BLOCKED",
                message: blockedPortMessage(30881),
                pending: false,
            },
            live("tcp://198.51.100.2:30881"),
            live("udp://198.51.100.1:30881"),
            live("udp://198.51.100.2:30881"),
        ]);
        expect(blockedPortMessage(30881)).toBe(
            "Port 30881 is blocked before it reaches the Server, almost always by the hosting provider's firewall. Open it there.",
        );
    });

    it("lists an exposure that keeps the client's address only on the Servers running a replica", () => {
        const kept = "Keeps the client's address, so it answers only on the Servers running a replica.";
        const app = { publicPorts: [exposure("UDP", true, 30882), exposure("TCP", false, 30883)] };
        expect(exposureAddresses(app, servers, new Set(["b"]))).toEqual([
            live("udp://198.51.100.2:30882", kept),
            live("tcp://198.51.100.1:30883"),
            live("tcp://198.51.100.2:30883"),
        ]);
        expect(exposureAddresses({ publicPorts: [exposure("UDP", true, 30882)] }, servers, new Set())).toEqual([]);
    });
});

describe("exposureAddressService.forApps", () => {
    const app = (id: string, exposures: ReturnType<typeof exposure>[]) => ({
        id,
        environmentId: "env",
        environment: { computeId: "compute-1" },
        publicPorts: exposures,
    });

    it("reads the Servers once, and the Replicas only for exposures that keep the client's address", async () => {
        mocks.nodes.mockResolvedValue([
            {
                name: "a",
                computeId: "compute-1",
                entranceAddress: "198.51.100.1",
                exposureScan: { blockedTcpPorts: [] },
            },
            { name: "b", computeId: "compute-1", entranceAddress: "198.51.100.2", exposureScan: null },
        ]);
        mocks.replicas.mockResolvedValue([{ appId: "media", server: { name: "a" } }]);
        const addresses = await exposureAddressService.forApps([
            app("relay", [exposure("TCP")]),
            app("media", [exposure("UDP", true, 30882)]),
            app("worker", []),
        ]);
        expect(addresses.get("relay")?.map(({ url }) => url)).toEqual([
            "tcp://198.51.100.1:30881",
            "tcp://198.51.100.2:30881",
        ]);
        expect(addresses.get("media")?.map(({ url }) => url)).toEqual(["udp://198.51.100.1:30882"]);
        expect(addresses.has("worker")).toBe(false);
        expect(mocks.nodes).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ where: { computeId: { in: ["compute-1"] }, entranceAddress: { not: null } } }),
        );
        expect(mocks.replicas).toHaveBeenCalledExactlyOnceWith({
            where: { appId: { in: ["media"] }, role: "APP", ready: true, desiredState: "RUN" },
            select: { appId: true, server: { select: { name: true } } },
        });
    });

    it("asks nothing for Apps without public ports", async () => {
        expect((await exposureAddressService.forApps([app("worker", [])])).size).toBe(0);
        expect(mocks.nodes).not.toHaveBeenCalled();
    });
});

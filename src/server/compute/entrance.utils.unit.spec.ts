const mocks = vi.hoisted(() => ({ compute: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { compute: { findUniqueOrThrow: mocks.compute } } } }));

import {
    chooseEntrances,
    DNS_FORGET_MS,
    type EntranceCandidate,
    entranceAddresses,
    listedAddresses,
    outOfDns,
    servesWebTraffic,
} from "./entrance.utils";

const NOW = new Date("2026-12-07T12:00:00Z");

const server = (id: string, address: string, overrides: Partial<EntranceCandidate> = {}): EntranceCandidate => ({
    id,
    roles: ["general", "ingress"],
    status: "ACTIVE",
    schedulable: true,
    connected: true,
    proxyApplied: true,
    probe: { address, tcp80: true, tcp443: true },
    ...overrides,
});

describe("chooseEntrances", () => {
    it("lists the passing Web traffic Servers at the address the outside probe reached, in order", () => {
        const servers = [
            server("c", "203.0.113.10"),
            server("a", "203.0.113.9"),
            server("apps-only", "203.0.113.1", { roles: ["general"] }),
            server("build", "203.0.113.2", { roles: ["build"] }),
            server("leaving", "203.0.113.3", { status: "DECOMMISSIONING" }),
            server("offline", "203.0.113.4", { connected: false }),
            server("no-proxy", "203.0.113.5", { proxyApplied: false }),
            server("unprobed", "203.0.113.6", { probe: null }),
            server("no-443", "203.0.113.7", { probe: { address: "203.0.113.7", tcp80: true, tcp443: false } }),
            server("no-80", "203.0.113.8", { probe: { address: "203.0.113.8", tcp80: false, tcp443: true } }),
            server("web-only", "203.0.113.11", { roles: ["ingress"] }),
        ];

        expect(chooseEntrances(servers)).toEqual([
            { id: "a", address: "203.0.113.9" },
            { id: "c", address: "203.0.113.10" },
            { id: "web-only", address: "203.0.113.11" },
        ]);
    });

    it("leaves a Server closed for its restart out while another passes, and keeps it as the last one", () => {
        const closed = server("restarting", "203.0.113.1", { schedulable: false });
        expect(chooseEntrances([closed, server("other", "203.0.113.2")])).toEqual([
            { id: "other", address: "203.0.113.2" },
        ]);
        expect(chooseEntrances([closed])).toEqual([{ id: "restarting", address: "203.0.113.1" }]);
        expect(chooseEntrances([])).toEqual([]);
    });
});

describe("leaving DNS", () => {
    const left = (ago: number) => ({ entranceAddress: null, entranceLeftAt: new Date(NOW.getTime() - ago) });

    it("counts a Server out of DNS once resolvers forgot it: the 60 s TTL and a margin", () => {
        expect(outOfDns({ entranceAddress: "203.0.113.1", entranceLeftAt: null }, NOW)).toBe(false);
        expect(outOfDns(left(60_000), NOW)).toBe(false);
        expect(outOfDns(left(DNS_FORGET_MS), NOW)).toBe(true);
        expect(outOfDns({ entranceAddress: null, entranceLeftAt: null }, NOW)).toBe(true);
    });

    it("serves the Routes with the Web traffic role, and without it until resolvers forgot the Server", () => {
        expect(servesWebTraffic({ roles: ["ingress"], entranceAddress: null, entranceLeftAt: null }, NOW)).toBe(true);
        expect(servesWebTraffic({ roles: ["general"], ...left(30_000) }, NOW)).toBe(true);
        expect(servesWebTraffic({ roles: ["general"], ...left(DNS_FORGET_MS) }, NOW)).toBe(false);
        expect(servesWebTraffic({ roles: ["build"], entranceAddress: null, entranceLeftAt: null }, NOW)).toBe(false);
    });
});

describe("entranceAddresses", () => {
    it("reads what DNS lists, and says why while it lists nothing", async () => {
        mocks.compute.mockResolvedValueOnce({ entranceAddresses: ["203.0.113.1"] });
        await expect(entranceAddresses("compute-1")).resolves.toEqual(["203.0.113.1"]);
        expect(mocks.compute).toHaveBeenCalledWith({
            where: { id: "compute-1" },
            select: { entranceAddresses: true },
        });
        mocks.compute.mockResolvedValueOnce({ entranceAddresses: [] });
        await expect(entranceAddresses("compute-1")).rejects.toThrow(
            "No Server of this Compute serves web traffic yet.",
        );
    });

    it("lists nothing, without failing, for a Compute no Server serves web traffic for", async () => {
        mocks.compute.mockResolvedValueOnce({ entranceAddresses: [] });
        await expect(listedAddresses("compute-1")).resolves.toEqual([]);
    });
});

const findMany = vi.hoisted(() => vi.fn());
vi.mock("../adapters/db.client", () => ({ default: { client: { computeNode: { findMany } } } }));

import { CONTAINER_NETWORK, ownAddresses, withOwnAddresses } from "./own-addresses.utils";

beforeEach(() => {
    findMany.mockReset();
    findMany.mockResolvedValue([
        { observedPublicIpv4: "198.51.100.20", entranceAddress: "198.51.100.20", privateIp: "10.10.0.2" },
        { observedPublicIpv4: "198.51.100.30", entranceAddress: null, privateIp: null },
        { observedPublicIpv4: null, entranceAddress: null, privateIp: "10.10.0.3" },
    ]);
});

it("names the container network and each Server's public and private addresses once", async () => {
    expect(await ownAddresses("compute-1")).toEqual([
        CONTAINER_NETWORK,
        "10.10.0.2",
        "10.10.0.3",
        "198.51.100.20",
        "198.51.100.30",
    ]);
    expect(findMany).toHaveBeenCalledWith({
        where: { computeId: "compute-1" },
        select: { observedPublicIpv4: true, entranceAddress: true, privateIp: true },
    });
});

it("adds the Compute's own addresses to an allow list once, and leaves an empty list empty", () => {
    expect(withOwnAddresses(["203.0.113.7", CONTAINER_NETWORK], [CONTAINER_NETWORK, "198.51.100.20"])).toEqual([
        "203.0.113.7",
        CONTAINER_NETWORK,
        "198.51.100.20",
    ]);
    expect(withOwnAddresses([], [CONTAINER_NETWORK])).toEqual([]);
});

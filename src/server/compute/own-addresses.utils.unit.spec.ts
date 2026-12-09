const findMany = vi.hoisted(() => vi.fn());
vi.mock("../adapters/db.client", () => ({ default: { client: { computeNode: { findMany } } } }));

import { CONTAINER_NETWORK, ownAddresses, withOwnAddresses } from "./own-addresses.utils";

beforeEach(() => {
    findMany.mockReset();
    findMany.mockResolvedValue([
        { publicIpv4: "198.51.100.20", privateIp: "10.10.0.2" },
        { publicIpv4: null, privateIp: "10.10.0.3" },
    ]);
});

it("names the container network and each Server's public and private addresses", async () => {
    expect(await ownAddresses("compute-1")).toEqual([CONTAINER_NETWORK, "10.10.0.2", "10.10.0.3", "198.51.100.20"]);
    expect(findMany).toHaveBeenCalledWith({
        where: { computeId: "compute-1" },
        select: { publicIpv4: true, privateIp: true },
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

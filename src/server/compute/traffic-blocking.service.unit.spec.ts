const mocks = vi.hoisted(() => ({
    nodeFindMany: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            computeTrafficBlocking: { findUnique: async () => ({ countries: ["RU", "CN"], cloudflareOnly: true }) },
            computeBlockedAddress: {
                findMany: async () => [{ address: "203.0.113.9" }, { address: "198.51.100.0/24" }],
            },
            computeNode: { findMany: mocks.nodeFindMany },
        },
    },
}));
vi.mock("../utils/cloudflare-ips.utils", () => ({
    cloudflareRanges: vi.fn(),
    controlPlaneAddress: () => "15.204.246.155",
    currentCloudflareRanges: () => ({ ipv4: ["173.245.48.0/20"], ipv6: ["2400:cb00::/32"] }),
}));
vi.mock("./ip-country.service", () => ({ default: { currentSha256: async () => "dataset" } }));

import trafficBlockingService from "./traffic-blocking.service";

it("describes the same blocking whatever order the Servers come back in, so the firewall revision holds still", async () => {
    const servers = [
        { observedPublicIpv4: "31.97.12.116", entranceAddress: "31.97.12.116", privateIp: "10.206.140.1" },
        { observedPublicIpv4: "72.60.68.205", entranceAddress: null, privateIp: "10.206.140.2" },
    ];
    mocks.nodeFindMany.mockResolvedValueOnce(servers).mockResolvedValueOnce([...servers].reverse());

    const first = await trafficBlockingService.desiredFor("compute-1");
    const second = await trafficBlockingService.desiredFor("compute-1");

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.blocking.addresses).toEqual(["198.51.100.0/24", "203.0.113.9"]);
    expect(first.blocking.countries).toEqual(["CN", "RU"]);
    expect(first.webSources).toContain("72.60.68.205");
});

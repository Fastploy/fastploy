import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    compute: vi.fn(),
    updateMany: vi.fn(),
    sync: vi.fn(),
    deleteByComment: vi.fn(),
    addresses: vi.fn(),
    delegation: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: { client: { compute: { findUniqueOrThrow: mocks.compute, updateMany: mocks.updateMany } } },
}));
vi.mock("../adapters/cloudflare-dns.adapter", () => ({
    default: { syncRecords: mocks.sync, deleteRecordsByComment: mocks.deleteByComment },
}));
vi.mock("../compute/entrance.utils", () => ({ entranceAddresses: mocks.addresses }));
vi.mock("./acme-delegation.service", () => ({
    default: { forCompute: mocks.delegation, target: ({ label }: { label: string }) => `${label}.acme.fastploy.app` },
}));

import generatedDomainService from "./generated-domain.service";

const labelled = (addressLabel: string | null, name = "Northwind") => ({ addressLabel, organization: { name } });
const uniqueViolation = () => new Prisma.PrismaClientKnownRequestError("taken", { code: "P2002", clientVersion: "7" });

describe("generated domains", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.app");
        mocks.addresses.mockResolvedValue(["144.91.94.213", "144.91.94.214"]);
        mocks.delegation.mockResolvedValue({ label: "a1b2c3" });
    });
    afterEach(() => vi.unstubAllEnvs());

    it("keeps a Compute's label once it has one", async () => {
        mocks.compute.mockResolvedValue(labelled("acme"));
        await expect(generatedDomainService.computeDomain("compute-1")).resolves.toBe("acme.fastploy.app");
        expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it("names a Compute after its Organization, skipping reserved and taken labels", async () => {
        mocks.compute.mockResolvedValue(labelled(null, "Acme"));
        mocks.updateMany
            .mockRejectedValueOnce(uniqueViolation()) // acme-2 belongs to another Organization
            .mockResolvedValueOnce({ count: 1 });

        await expect(generatedDomainService.computeDomain("compute-1")).resolves.toBe("acme-3.fastploy.app");

        // "acme" is where certificate challenges live, so the first candidate is acme-2.
        expect(mocks.updateMany.mock.calls.map(([call]) => call.data.addressLabel)).toEqual(["acme-2", "acme-3"]);
        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: { id: "compute-1", addressLabel: null },
            data: { addressLabel: "acme-3" },
        });
    });

    it("takes the label another request chose first", async () => {
        mocks.compute.mockResolvedValueOnce(labelled(null)).mockResolvedValueOnce({ addressLabel: "northwind-2" });
        mocks.updateMany.mockResolvedValue({ count: 0 });
        await expect(generatedDomainService.computeDomain("compute-1")).resolves.toBe("northwind-2.fastploy.app");
    });

    it("accepts one label below the Compute's domain and rejects anything else", () => {
        const allowed = (hostname: string) => () => generatedDomainService.assertAllowed(hostname, "acme.fastploy.app");
        expect(allowed("web.acme.fastploy.app")).not.toThrow();
        expect(allowed("a.b.acme.fastploy.app")).toThrow("one name below acme.fastploy.app");
        expect(allowed("web.other.fastploy.app")).toThrow("one name below acme.fastploy.app");
        expect(allowed("acme.fastploy.app")).toThrow("one name below");
        expect(allowed("storage-0123456789ab.acme.fastploy.app")).toThrow("reserved");
    });

    it("joins names into a single DNS label", () => {
        expect(generatedDomainService.suggestLabel("My Shop!", "web")).toBe("my-shop-web");
        expect(generatedDomainService.suggestLabel("x".repeat(80))).toHaveLength(63);
    });

    it("publishes each Compute's CNAME target at the addresses its DNS lists, so it follows its entrances", async () => {
        const target = generatedDomainService.computeTarget("compute-1");
        expect(target).toMatch(/^compute-[a-f0-9]{12}\.fastploy\.app$/);

        await generatedDomainService.publishComputeTarget("compute-1");

        expect(mocks.sync).toHaveBeenCalledWith(
            "A",
            target,
            ["144.91.94.213", "144.91.94.214"],
            "Fastploy Compute compute-1",
        );
    });

    it("points the Compute's wildcard at its entrances and delegates its certificate challenges", async () => {
        mocks.compute.mockResolvedValue(labelled("acme"));

        await expect(generatedDomainService.publishCompute("compute-1")).resolves.toBe("acme.fastploy.app");

        expect(mocks.sync).toHaveBeenCalledWith(
            "A",
            "*.acme.fastploy.app",
            ["144.91.94.213", "144.91.94.214"],
            "Fastploy Compute compute-1",
        );
        expect(mocks.sync).toHaveBeenCalledWith(
            "CNAME",
            "_acme-challenge.acme.fastploy.app",
            ["a1b2c3.acme.fastploy.app"],
            "Fastploy Compute compute-1",
        );
    });

    it("points the Compute's wildcard at its entrances and its certificate challenge at its delegation", async () => {
        mocks.compute.mockResolvedValue(labelled("acme"));
        mocks.addresses.mockResolvedValue(["144.91.94.213"]);
        mocks.delegation.mockResolvedValue({ label: "a1b2c3" });

        await expect(generatedDomainService.publishCompute("compute-1")).resolves.toBe("acme.fastploy.app");

        expect(mocks.sync.mock.calls).toEqual([
            ["CNAME", "_acme-challenge.acme.fastploy.app", ["a1b2c3.acme.fastploy.app"], "Fastploy Compute compute-1"],
            ["A", "*.acme.fastploy.app", ["144.91.94.213"], "Fastploy Compute compute-1"],
        ]);
    });

    it("points the Compute's wildcard and target at the entrances it is given", async () => {
        mocks.compute.mockResolvedValue(labelled("acme"));

        await generatedDomainService.republishCompute("compute-1", ["144.91.94.214"]);

        expect(mocks.sync.mock.calls).toEqual([
            ["A", "*.acme.fastploy.app", ["144.91.94.214"], "Fastploy Compute compute-1"],
            ["A", generatedDomainService.computeTarget("compute-1"), ["144.91.94.214"], "Fastploy Compute compute-1"],
        ]);
        expect(mocks.addresses).not.toHaveBeenCalled();
    });

    it("removes every name of a Compute together", async () => {
        await generatedDomainService.unpublishCompute("compute-1");
        expect(mocks.deleteByComment).toHaveBeenCalledWith("Fastploy Compute compute-1");
    });
});

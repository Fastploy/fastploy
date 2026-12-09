const mocks = vi.hoisted(() => ({
    findDelegation: vi.fn(),
    createDelegation: vi.fn(),
    findCompute: vi.fn(),
    findDomains: vi.fn(),
    recordValues: vi.fn(),
    syncRecords: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            acmeDelegation: { findUnique: mocks.findDelegation, create: mocks.createDelegation },
            compute: { findUniqueOrThrow: mocks.findCompute },
            domain: { findMany: mocks.findDomains },
        },
    },
}));
vi.mock("../adapters/cloudflare-dns.adapter", () => ({
    default: { recordValues: mocks.recordValues, syncRecords: mocks.syncRecords },
}));

import acmeDelegationService from "./acme-delegation.service";

function delegation(overrides: Record<string, unknown> = {}) {
    return {
        id: "delegation-1",
        organizationId: "org-1",
        domainId: "domain-1",
        computeId: null,
        label: "5f0f9c4e-0a1f-4d9b-9d9f-2f1c2f3c4d5e",
        ...overrides,
    };
}

describe("ACME challenge delegation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.app");
        mocks.recordValues.mockResolvedValue([]);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("creates one delegation per domain and reuses it afterwards", async () => {
        mocks.findDelegation.mockResolvedValueOnce(null);
        mocks.createDelegation.mockResolvedValueOnce(delegation());
        const created = await acmeDelegationService.forDomain({ id: "domain-1", organizationId: "org-1" });
        expect(acmeDelegationService.target(created)).toBe(`${created.label}.acme.fastploy.app`);

        mocks.findDelegation.mockResolvedValueOnce(delegation());
        await acmeDelegationService.forDomain({ id: "domain-1", organizationId: "org-1" });
        expect(mocks.createDelegation).toHaveBeenCalledTimes(1);
    });

    it("publishes a challenge value and keeps the previous one, so a wildcard can validate too", async () => {
        mocks.recordValues.mockResolvedValue(["older-value"]);

        await acmeDelegationService.publishValue(delegation() as never, "new-value");

        expect(mocks.syncRecords).toHaveBeenCalledWith(
            "TXT",
            `${delegation().label}.acme.fastploy.app`,
            ["new-value", "older-value"],
            "Fastploy Domain domain-1",
        );
    });

    it("keeps every value of a burst of certificates for one Compute, writing one update at a time", async () => {
        let stored: string[] = [];
        mocks.recordValues.mockImplementation(async () => stored);
        mocks.syncRecords.mockImplementation(async (_type: string, _name: string, values: string[]) => {
            await Promise.resolve();
            stored = values;
        });
        const values = Array.from({ length: 5 }, (_, index) => `value-${index}`);
        await Promise.all(values.map((value) => acmeDelegationService.publishValue(delegation() as never, value)));
        expect([...stored].sort()).toEqual(values);
        stored = Array.from({ length: 16 }, (_, index) => `old-${index}`);
        await acmeDelegationService.publishValue(delegation() as never, "newest");
        expect(stored).toHaveLength(16);
        expect(stored[0]).toBe("newest");
        expect(stored).not.toContain("old-15");
    });

    it("removes one value the worker answered with, and keeps the values of orders still under way", async () => {
        mocks.recordValues.mockResolvedValue(["answered", "other-order"]);
        const compute = delegation({ domainId: null, computeId: "compute-1" });
        await acmeDelegationService.removeValue(compute as never, "answered");
        expect(mocks.syncRecords).toHaveBeenLastCalledWith(
            "TXT",
            `${delegation().label}.acme.fastploy.app`,
            ["other-order"],
            "Fastploy Compute compute-1",
        );
        await acmeDelegationService.publishValue(compute as never, "next");
        expect(mocks.syncRecords.mock.lastCall?.[2]).toEqual(["next", "answered", "other-order"]);
    });
});

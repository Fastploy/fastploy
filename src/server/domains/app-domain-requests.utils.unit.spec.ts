const mocks = vi.hoisted(() => ({
    findFirst: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    sync: vi.fn(),
    findDomain: vi.fn(),
    save: vi.fn(),
    findApp: vi.fn(),
    verifyDomain: vi.fn(),
    generateDomain: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            appDomain: { findFirst: mocks.findFirst, findUniqueOrThrow: mocks.findUniqueOrThrow },
            app: { findUniqueOrThrow: mocks.findApp },
            domain: { findFirst: mocks.findDomain },
        },
    },
}));
vi.mock("@/server/adapters/domain-dns.adapter", () => ({ DomainDnsUnavailableError: class extends Error {} }));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: { withMutableApp: (_appId: string, operation: () => Promise<unknown>) => operation() },
}));
vi.mock("@/server/domains/generated-domain.service", () => ({
    default: { computeDomain: async (computeId: string) => `${computeId}.fastploy.app` },
}));
vi.mock("@/server/domains/domain.service", () => ({ default: { verify: mocks.verifyDomain } }));
vi.mock("@/server/domains/app-domain.service", () => ({
    default: { sync: mocks.sync, save: mocks.save, generateDomain: mocks.generateDomain },
}));

import {
    checkRequestedAppDomain,
    generateRequestedAppDomain,
    saveRequestedAppDomain,
} from "./app-domain-requests.utils";

beforeEach(() => vi.resetAllMocks());

it("checks a domain now, and says it is live", async () => {
    mocks.findUniqueOrThrow.mockResolvedValue({ hostname: "shop.example.com", domainId: null, domain: null });
    mocks.sync.mockResolvedValue({ status: "ACTIVE", statusMessage: null });

    await expect(checkRequestedAppDomain("org-a", "app-domain-a")).resolves.toEqual({
        status: "ACTIVE",
        message: "shop.example.com is live",
    });
    expect(mocks.verifyDomain).not.toHaveBeenCalled();
});

it("checks the certificate record of a domain that is not verified yet before the domain", async () => {
    mocks.findUniqueOrThrow.mockResolvedValue({
        hostname: "shop.example.com",
        domainId: "domain-1",
        domain: { status: "PENDING" },
    });
    mocks.verifyDomain.mockResolvedValue({ status: "VERIFIED" });
    mocks.sync.mockResolvedValue({ status: "PENDING_DNS", statusMessage: "Add the record *.example.com." });

    await expect(checkRequestedAppDomain("org-a", "app-domain-a")).resolves.toEqual({
        status: "PENDING_DNS",
        message: "Add the record *.example.com.",
    });
    expect(mocks.verifyDomain).toHaveBeenCalledWith("org-a", "domain-1");
    expect(mocks.verifyDomain.mock.invocationCallOrder[0]).toBeLessThan(mocks.sync.mock.invocationCallOrder[0]);
});

describe("a saved domain", () => {
    const input = { appId: "app-a", id: null, subdomain: "shop", domainId: null, pathPrefix: "/", port: 80 };
    beforeEach(() => {
        mocks.save.mockResolvedValue({ id: "app-domain-1", status: "PENDING_DNS" });
        mocks.sync.mockResolvedValue({ status: "ISSUING_CERTIFICATE" });
    });

    it("uses the App's Compute domain for a generated domain and requires a name", async () => {
        mocks.findApp.mockResolvedValue({ name: "shop", environment: { computeId: "acme" } });
        await expect(saveRequestedAppDomain("org-a", input)).resolves.toEqual({
            appDomainId: "app-domain-1",
            status: "ISSUING_CERTIFICATE",
        });
        expect(mocks.findApp).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "app-a" } }));
        expect(mocks.save).toHaveBeenCalledWith(
            "org-a",
            expect.objectContaining({ hostname: "shop.acme.fastploy.app" }),
        );

        await expect(saveRequestedAppDomain("org-a", { ...input, subdomain: "" })).rejects.toThrow(
            "Enter a name for the generated domain.",
        );
    });

    it("uses the Organization's own domain, with or without a subdomain", async () => {
        mocks.findDomain.mockResolvedValue({ name: "example.com" });

        await saveRequestedAppDomain("org-a", { ...input, domainId: "domain-1" });
        await saveRequestedAppDomain("org-a", { ...input, domainId: "domain-1", subdomain: "" });

        expect(mocks.findDomain).toHaveBeenCalledWith({ where: { id: "domain-1", organizationId: "org-a" } });
        expect(mocks.save.mock.calls.map(([, appDomain]) => appDomain.hostname)).toEqual([
            "shop.example.com",
            "example.com",
        ]);
    });

    it("rejects a domain outside the Organization, and a hostname of another App", async () => {
        mocks.findDomain.mockResolvedValue(null);
        await expect(saveRequestedAppDomain("org-a", { ...input, domainId: "foreign" })).rejects.toThrow(
            "Domain not found.",
        );
        mocks.findFirst.mockResolvedValue(null);
        await expect(saveRequestedAppDomain("org-a", { ...input, id: "app-domain-b" })).rejects.toThrow(
            "Domain not found.",
        );
        expect(mocks.findFirst).toHaveBeenCalledWith({
            where: { id: "app-domain-b", appId: "app-a" },
            select: { id: true },
        });
        expect(mocks.save).not.toHaveBeenCalled();
    });
});

it("generates a domain for the App and returns its status after the first sync", async () => {
    mocks.generateDomain.mockResolvedValue({ id: "app-domain-1", status: "PENDING_DNS" });
    mocks.sync.mockResolvedValue({ status: "ISSUING_CERTIFICATE" });
    await expect(generateRequestedAppDomain("org-a", "app-a")).resolves.toEqual({
        appDomainId: "app-domain-1",
        status: "ISSUING_CERTIFICATE",
    });
    expect(mocks.generateDomain).toHaveBeenCalledWith("org-a", "app-a");

    mocks.generateDomain.mockRejectedValueOnce(new Error("This App already has a generated domain."));
    await expect(generateRequestedAppDomain("org-a", "app-a")).rejects.toThrow(
        "This App already has a generated domain.",
    );
});

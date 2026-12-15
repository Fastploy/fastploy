const mocks = vi.hoisted(() => ({
    findFirst: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    sync: vi.fn(),
    findDomain: vi.fn(),
    save: vi.fn(),
    findApp: vi.fn(),
    verifyDomain: vi.fn(),
    generateDomain: vi.fn(),
    findCovering: vi.fn(),
    addFor: vi.fn(),
    removeDomain: vi.fn(),
    recordsFor: vi.fn(),
    onCloudflare: vi.fn(),
    offer: vi.fn(),
    findDomains: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            appDomain: { findFirst: mocks.findFirst, findUniqueOrThrow: mocks.findUniqueOrThrow },
            app: { findUniqueOrThrow: mocks.findApp },
            domain: { findFirst: mocks.findDomain, findMany: mocks.findDomains },
        },
    },
}));
vi.mock("@/server/adapters/domain-dns.adapter", () => ({
    DomainDnsUnavailableError: class extends Error {},
    default: { onCloudflare: mocks.onCloudflare },
}));
vi.mock("@/server/connections/cloudflare-connection.service", () => ({ default: { offer: mocks.offer } }));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: { withMutableApp: (_appId: string, operation: () => Promise<unknown>) => operation() },
}));
vi.mock("@/server/domains/generated-domain.service", () => ({
    default: {
        isGenerated: (hostname: string) => hostname.endsWith(".fastploy.app"),
        suggestLabel: (name: string) => name.toLowerCase(),
    },
}));
vi.mock("@/server/domains/domain.service", () => ({
    default: {
        verify: mocks.verifyDomain,
        findCovering: mocks.findCovering,
        addFor: mocks.addFor,
        remove: mocks.removeDomain,
        recordsFor: mocks.recordsFor,
    },
}));
vi.mock("@/server/domains/app-domain.service", () => ({
    default: { sync: mocks.sync, save: mocks.save, generateDomain: mocks.generateDomain },
}));

import { DomainDnsUnavailableError } from "@/server/adapters/domain-dns.adapter";
import {
    appDomainOptions,
    appDomainSetup,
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
    const input = {
        appId: "app-a",
        id: null,
        hostname: "shop.example.com",
        pathPrefix: "/",
        port: 80,
        mayAddDomain: true,
    };
    beforeEach(() => {
        mocks.save.mockResolvedValue({ id: "app-domain-1", status: "PENDING_DNS" });
        mocks.sync.mockResolvedValue({ status: "ISSUING_CERTIFICATE" });
        mocks.findCovering.mockResolvedValue({ id: "domain-1", name: "example.com" });
    });

    it("saves the hostname on the domain the Organization added, and answers its first status", async () => {
        await expect(saveRequestedAppDomain("org-a", input)).resolves.toEqual({
            appDomainId: "app-domain-1",
            status: "ISSUING_CERTIFICATE",
        });
        expect(mocks.findCovering).toHaveBeenCalledWith("org-a", "shop.example.com");
        expect(mocks.addFor).not.toHaveBeenCalled();
        expect(mocks.save).toHaveBeenCalledWith("org-a", {
            appId: "app-a",
            id: undefined,
            hostname: "shop.example.com",
            pathPrefix: "/",
            port: 80,
        });
    });

    it("adds the domain of a hostname nobody added yet in the same step, for those who may", async () => {
        mocks.findCovering.mockResolvedValue(undefined);
        await saveRequestedAppDomain("org-a", input);
        expect(mocks.addFor).toHaveBeenCalledWith("org-a", "shop.example.com");
        expect(mocks.addFor.mock.invocationCallOrder[0]).toBeLessThan(mocks.save.mock.invocationCallOrder[0]);

        await expect(saveRequestedAppDomain("org-a", { ...input, mayAddDomain: false })).rejects.toThrow(
            "Ask an admin to add the domain of shop.example.com on the Domains page.",
        );
        expect(mocks.save).toHaveBeenCalledTimes(1);
    });

    it("removes the domain it added when the hostname is refused, and keeps one added before", async () => {
        mocks.findCovering.mockResolvedValue(undefined);
        mocks.addFor.mockResolvedValue({ id: "domain-9" });
        mocks.removeDomain.mockResolvedValue(undefined);
        mocks.save.mockRejectedValueOnce(new Error("www.example.com is already in use."));
        await expect(saveRequestedAppDomain("org-a", input)).rejects.toThrow("already in use");
        expect(mocks.removeDomain).toHaveBeenCalledWith("org-a", "domain-9");

        mocks.findCovering.mockResolvedValue({ id: "domain-1", name: "example.com" });
        mocks.save.mockRejectedValueOnce(new Error("www.example.com is already in use."));
        await expect(saveRequestedAppDomain("org-a", input)).rejects.toThrow("already in use");
        expect(mocks.removeDomain).toHaveBeenCalledTimes(1);
    });

    it("adds no domain for a generated hostname or a change to an App domain", async () => {
        mocks.findCovering.mockResolvedValue(undefined);
        await saveRequestedAppDomain("org-a", { ...input, hostname: "shop.acme.fastploy.app" });
        mocks.findFirst.mockResolvedValue({ id: "app-domain-1" });
        await saveRequestedAppDomain("org-a", { ...input, id: "app-domain-1" });
        expect(mocks.addFor).not.toHaveBeenCalled();
        expect(mocks.save).toHaveBeenCalledTimes(2);
    });

    it("rejects a hostname of another App", async () => {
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

it("offers every domain of the Organization, whatever Compute, with a name for the App", async () => {
    mocks.findApp.mockResolvedValue({ name: "Shop" });
    mocks.findDomains.mockResolvedValue([{ id: "domain-1", name: "example.com", status: "VERIFIED" }]);
    await expect(appDomainOptions("org-a", "app-a")).resolves.toEqual({
        appSubdomain: "shop",
        domains: [{ id: "domain-1", name: "example.com", status: "VERIFIED" }],
    });
    expect(mocks.findDomains).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: "org-a" } }));
});

describe("an App domain's setup", () => {
    const appDomain = (domain: object | null) => ({
        hostname: "shop.example.com",
        status: "PENDING_DNS",
        statusMessage: "Waiting for DNS records.",
        domain,
    });
    const record = { purpose: "TRAFFIC", type: "CNAME", name: "shop.example.com", value: "t", state: "MISSING" };

    it("asks nothing of a generated domain or one in a zone Fastploy manages", async () => {
        mocks.findUniqueOrThrow.mockResolvedValueOnce(appDomain(null));
        await expect(appDomainSetup("org-a", "app-domain-1", true)).resolves.toMatchObject({
            provider: "GENERATED",
            domainName: null,
            records: [],
        });
        mocks.findUniqueOrThrow.mockResolvedValueOnce(
            appDomain({ id: "domain-1", name: "example.com", cloudflareZoneId: "z" }),
        );
        await expect(appDomainSetup("org-a", "app-domain-1", true)).resolves.toMatchObject({
            provider: "MANAGED",
            domainName: "example.com",
            records: [],
            offerCloudflare: null,
        });
        expect(mocks.recordsFor).not.toHaveBeenCalled();
    });

    it("offers Cloudflare beside the records when the domain's nameservers are Cloudflare's", async () => {
        mocks.findUniqueOrThrow.mockResolvedValue(
            appDomain({ id: "domain-1", name: "example.com", cloudflareZoneId: null }),
        );
        mocks.recordsFor.mockResolvedValue([record]);
        mocks.onCloudflare.mockResolvedValue(true);
        mocks.offer.mockResolvedValue("connect");
        await expect(appDomainSetup("org-a", "app-domain-1", true)).resolves.toEqual({
            hostname: "shop.example.com",
            domainName: "example.com",
            status: "PENDING_DNS",
            statusMessage: "Waiting for DNS records.",
            provider: "CLOUDFLARE",
            offerCloudflare: "connect",
            askAdminForCloudflare: false,
            records: [record],
        });
        // Connecting Cloudflare is an admin's: anyone else is told to ask one.
        await expect(appDomainSetup("org-a", "app-domain-1", false)).resolves.toMatchObject({
            offerCloudflare: null,
            askAdminForCloudflare: true,
        });
        expect(mocks.recordsFor).toHaveBeenCalledWith("org-a", "domain-1", "shop.example.com");
        expect(mocks.onCloudflare).toHaveBeenCalledWith("example.com");

        // Any other provider: the records alone. DNS that does not answer shows none for now.
        mocks.onCloudflare.mockResolvedValue(false);
        mocks.recordsFor.mockRejectedValue(new DomainDnsUnavailableError());
        await expect(appDomainSetup("org-a", "app-domain-1", true)).resolves.toMatchObject({
            provider: "OTHER",
            offerCloudflare: null,
            records: [],
        });
        mocks.recordsFor.mockRejectedValue(new Error("database down"));
        await expect(appDomainSetup("org-a", "app-domain-1", true)).rejects.toThrow("database down");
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

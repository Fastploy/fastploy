import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    forgetSslMode: vi.fn(),
    create: vi.fn(),
    findFirst: vi.fn(),
    holder: vi.fn(),
    updateManyAppDomains: vi.fn(),
    signalCompute: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    cnames: vi.fn(),
    authoritative: vi.fn(),
    addresses: vi.fn(),
    domains: vi.fn(),
    appsWithDomains: vi.fn(),
    delegation: vi.fn(),
    listedAddresses4Compute: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    adopt: vi.fn(),
    syncManaged: vi.fn(),
    releaseManaged: vi.fn(),
    publishTarget: vi.fn(),
    delegationRecord: vi.fn(),
    clearDelegation: vi.fn(),
    deleteDomain: vi.fn(),
    findListed: vi.fn(),
}));
vi.mock("../adapters/db.client", () => {
    const client = {
        domain: {
            create: mocks.create,
            // Only the search for another Organization's Domain names a status.
            findFirst: (query: { where: { status?: string } }) =>
                query.where.status ? mocks.holder(query) : mocks.findFirst(query),
            findMany: mocks.findMany,
            findUniqueOrThrow: mocks.findUniqueOrThrow,
            findFirstOrThrow: mocks.findListed,
            update: mocks.update,
            delete: mocks.deleteDomain,
        },
        appDomain: {
            count: mocks.domains,
            findMany: mocks.appsWithDomains,
            updateMany: mocks.updateManyAppDomains,
        },
        acmeDelegation: { findUnique: mocks.delegationRecord },
        $transaction: (write: (tx: unknown) => unknown) => write(client),
    };
    return { default: { client } };
});
vi.mock("../compute/security-policy.service", () => ({ signalCompute: mocks.signalCompute }));
vi.mock("../adapters/domain-dns.adapter", () => ({
    default: { cnames: mocks.cnames, addresses: mocks.addresses, authoritativeCnames: mocks.authoritative },
}));
vi.mock("./acme-delegation.service", () => ({
    default: {
        forDomain: mocks.delegation,
        target: ({ label }: { label: string }) => `${label}.acme.fastploy.app`,
        clear: mocks.clearDelegation,
    },
}));
vi.mock("./cloudflare-domain.service", () => ({
    default: {
        adopt: mocks.adopt,
        sync: mocks.syncManaged,
        release: mocks.releaseManaged,
        forgetSslMode: mocks.forgetSslMode,
    },
}));
vi.mock("./generated-domain.service", async (importOriginal) => {
    const original = (await importOriginal<typeof import("./generated-domain.service")>()).default;
    return {
        default: {
            platformDomain: () => original.platformDomain(),
            computeTarget: (computeId: string) => original.computeTarget(computeId),
            publishComputeTarget: mocks.publishTarget,
        },
    };
});
vi.mock("../compute/entrance.utils", () => ({
    listedAddresses: mocks.listedAddresses4Compute,
}));

import computeService from "../compute/compute.service";
import domainService from "./domain.service";
import generatedDomainService from "./generated-domain.service";

const pending = { id: "domain-1", organizationId: "org-1", name: "example.com", status: "PENDING" };

describe("organization domains", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_ENCRYPTION_KEY", "k".repeat(64));
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.app");
        mocks.findFirst.mockResolvedValue(pending);
        mocks.update.mockImplementation(async ({ data }) => ({ ...pending, ...data }));
        mocks.delegation.mockResolvedValue({ label: "a1b2c3" });
        mocks.cnames.mockResolvedValue([]);
        mocks.authoritative.mockResolvedValue(undefined);
        mocks.listedAddresses4Compute.mockResolvedValue(["144.91.94.213", "144.91.94.214"]);
        mocks.adopt.mockResolvedValue(false);
        mocks.publishTarget.mockResolvedValue(undefined);
        mocks.releaseManaged.mockResolvedValue(undefined);
        mocks.appsWithDomains.mockResolvedValue([]);
        mocks.findUniqueOrThrow.mockImplementation(async () => mocks.create.mock.results.at(-1)?.value);
        domainService.forgetDnsRecords(pending.id);
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.useRealTimers();
    });

    it("accepts registrable domains and their subdomains, not public suffixes or the platform's own names", async () => {
        mocks.create.mockImplementation(async ({ data }) => data);
        await expect(domainService.add("org-1", "Example.COM.")).resolves.toMatchObject({ name: "example.com" });
        await expect(domainService.add("org-1", "eu.example.com")).resolves.toMatchObject({ name: "eu.example.com" });
        await expect(domainService.add("org-1", "co.uk")).rejects.toThrow("Enter a domain you can register");
        await expect(domainService.add("org-1", "shop.fastploy.app")).rejects.toThrow("domains are generated");
        await expect(domainService.add("org-1", "fastploy.app")).rejects.toThrow("domains are generated");
        // A zone that holds the platform domain is a domain like any other, added by name or through a hostname.
        vi.stubEnv("FP_PLATFORM_DOMAIN", "apps.example.org");
        await expect(domainService.add("org-1", "example.org")).resolves.toMatchObject({ name: "example.org" });
        await expect(domainService.addFor("org-1", "www.example.org")).resolves.toMatchObject({ name: "example.org" });
        await expect(domainService.add("org-1", "apps.example.org")).rejects.toThrow(
            "apps.example.org domains are generated",
        );
    });

    it("adds a domain by its name alone, and lets a connected Cloudflare zone write its record", async () => {
        mocks.create.mockImplementation(async ({ data }) => ({ id: "domain-2", cloudflareZoneId: null, ...data }));
        await domainService.add("org-1", "example.com");
        expect(mocks.create).toHaveBeenCalledWith({ data: { organizationId: "org-1", name: "example.com" } });
        expect(mocks.adopt).toHaveBeenLastCalledWith(expect.objectContaining({ name: "example.com" }));
        // Nothing points at a Compute until an App uses a hostname or every subdomain is served.
        expect(mocks.publishTarget).not.toHaveBeenCalled();
    });

    it("adds the registrable domain above a hostname", async () => {
        mocks.create.mockImplementation(async ({ data }) => ({ id: "domain-2", ...data }));
        await expect(domainService.addFor("org-1", "www.shop.example.co.uk")).resolves.toMatchObject({
            name: "example.co.uk",
        });
    });

    it("refuses a name that is already in the Organization", async () => {
        mocks.create.mockRejectedValue(
            new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "7" }),
        );
        await expect(domainService.add("org-1", "example.com")).rejects.toThrow(
            "example.com is already in this Organization.",
        );
    });

    it("asks other DNS providers for one CNAME to the Compute target, checked against public DNS", async () => {
        const target = generatedDomainService.computeTarget("compute-1");
        mocks.addresses.mockResolvedValueOnce({ ipv4: ["144.91.94.213", "144.91.94.214"], ipv6: [] });
        const [certificate, ...traffic] = await domainService.dnsRecords({
            ...pending,
            computeId: "compute-1",
            appDomains: [],
        } as never);
        expect(certificate).toMatchObject({
            type: "CNAME",
            name: "_acme-challenge.example.com",
            value: "a1b2c3.acme.fastploy.app",
            state: "MISSING",
        });
        expect(mocks.cnames).toHaveBeenCalledWith("_acme-challenge.example.com");
        expect(traffic).toEqual([
            expect.objectContaining({ type: "CNAME", name: "*.example.com", value: target, state: "FOUND" }),
        ]);
        expect(target).toMatch(/^compute-[a-f0-9]{12}\.fastploy\.app$/);
        expect(mocks.addresses.mock.calls[0][0]).toMatch(/^fastploy-[a-f0-9]{8}\.example\.com$/);

        domainService.forgetDnsRecords(pending.id);
        mocks.addresses.mockResolvedValueOnce({ ipv4: ["203.0.113.9"], ipv6: [] });
        const [, elsewhere] = await domainService.dnsRecords({
            ...pending,
            computeId: "compute-1",
            appDomains: [],
        } as never);
        expect(elsewhere).toMatchObject({ state: "MISMATCH", found: [{ type: "A", value: "203.0.113.9" }] });
        await expect(
            domainService.dnsRecords({ ...pending, computeId: null, appDomains: [] } as never),
        ).resolves.toHaveLength(1);
    });

    it("names the record DNS shows instead, and tells a record the nameservers hold from a missing one", async () => {
        const target = generatedDomainService.computeTarget("compute-1");
        mocks.addresses.mockResolvedValue({ ipv4: [], ipv6: [] });
        // The certificate record points elsewhere; the wildcard is at the domain's nameservers, not public yet.
        mocks.cnames.mockImplementation(async (name: string) =>
            name.startsWith("_acme-challenge") ? ["old.acme-dns.example.net"] : [],
        );
        mocks.authoritative.mockImplementation(async (name: string) =>
            name.startsWith("_acme-challenge") ? ["old.acme-dns.example.net"] : [target],
        );
        const [certificate, traffic] = await domainService.dnsRecords({
            ...pending,
            computeId: "compute-1",
            appDomains: [],
        } as never);
        expect(certificate).toMatchObject({
            state: "MISMATCH",
            found: [{ type: "CNAME", value: "old.acme-dns.example.net" }],
        });
        expect(traffic).toMatchObject({ name: "*.example.com", state: "PROPAGATING" });
        expect(mocks.authoritative.mock.calls.at(-1)?.[0]).toMatch(/^fastploy-[a-f0-9]{8}\.example\.com$/);

        mocks.authoritative.mockResolvedValue(["a1b2c3.acme.fastploy.app"]);
        mocks.cnames.mockResolvedValue([]);
        const [waiting] = await domainService.dnsRecords({ ...pending, computeId: null, appDomains: [] } as never);
        expect(waiting).toMatchObject({ state: "PROPAGATING", found: [] });
    });

    it("remembers a DNS reading for 30 seconds, until the domain changes or Check DNS asks again", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const domain = { ...pending, computeId: "compute-1", appDomains: [] } as never;
        mocks.addresses.mockResolvedValue({ ipv4: ["144.91.94.213", "144.91.94.214"], ipv6: [] });
        const [first, second] = await Promise.all([domainService.dnsRecords(domain), domainService.dnsRecords(domain)]);
        expect(second).toBe(first);
        expect(mocks.addresses).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(29_000);
        await domainService.dnsRecords(domain);
        expect(mocks.addresses).toHaveBeenCalledTimes(1);

        // Another Compute or hostname set is another reading.
        await domainService.dnsRecords({ ...pending, computeId: "compute-2", appDomains: [] } as never);
        expect(mocks.addresses).toHaveBeenCalledTimes(2);

        await domainService.dnsRecords(domain);
        vi.advanceTimersByTime(31_000);
        await domainService.dnsRecords(domain);
        expect(mocks.addresses).toHaveBeenCalledTimes(4);

        // Check DNS reads afresh, Cloudflare's SSL mode included.
        mocks.forgetSslMode.mockClear();
        await domainService.verify("org-1", pending.id);
        await domainService.dnsRecords(domain);
        expect(mocks.addresses).toHaveBeenCalledTimes(5);
        expect(mocks.forgetSslMode).toHaveBeenCalledWith(pending.id);
    });

    it("does not keep a DNS reading that failed", async () => {
        const domain = { ...pending, computeId: "compute-1", appDomains: [] } as never;
        mocks.addresses.mockRejectedValueOnce(new Error("resolver down"));
        await expect(domainService.dnsRecords(domain)).rejects.toThrow("resolver down");
        mocks.addresses.mockResolvedValue({ ipv4: ["144.91.94.213"], ipv6: [] });
        await expect(domainService.dnsRecords(domain)).resolves.toHaveLength(2);
    });

    it("lists one A record per entrance for a domain Fastploy manages in Cloudflare", async () => {
        const managed = { ...pending, cloudflareZoneId: "zone-1", computeId: "compute-1", appDomains: [] };
        mocks.addresses.mockResolvedValueOnce({ ipv4: ["144.91.94.213"], ipv6: [] });
        const [, first, second] = await domainService.dnsRecords(managed as never);
        expect([first, second]).toMatchObject([
            { type: "A", name: "*.example.com", value: "144.91.94.213", state: "FOUND" },
            { type: "A", name: "*.example.com", value: "144.91.94.214", state: "MISSING" },
        ]);
    });

    const onCompute = (hostname: string, computeId = "compute-1") => ({
        hostname,
        app: { environment: { computeId } },
    });

    it("asks for each hostname the wildcard does not serve, on its App's Compute, each deeper one with its own delegation", async () => {
        mocks.addresses.mockResolvedValue({ ipv4: ["144.91.94.213", "144.91.94.214"], ipv6: [] });
        const records = await domainService.dnsRecords({
            ...pending,
            computeId: "compute-1",
            appDomains: [
                onCompute("shop.example.com"),
                onCompute("eu.shop.example.com"),
                onCompute("example.com"),
                onCompute("api.example.com", "compute-2"),
            ],
        } as never);
        expect(records.map(({ type, name, value }) => `${type} ${name} ${value}`)).toEqual([
            "CNAME _acme-challenge.example.com a1b2c3.acme.fastploy.app",
            `CNAME *.example.com ${generatedDomainService.computeTarget("compute-1")}`,
            `CNAME eu.shop.example.com ${generatedDomainService.computeTarget("compute-1")}`,
            `CNAME example.com ${generatedDomainService.computeTarget("compute-1")}`,
            `CNAME api.example.com ${generatedDomainService.computeTarget("compute-2")}`,
            "CNAME _acme-challenge.eu.shop.example.com a1b2c3.acme.fastploy.app",
        ]);
        expect(mocks.listedAddresses4Compute.mock.calls).toEqual([["compute-1"], ["compute-2"]]);
    });

    it("asks for every hostname's own record while the domain does not serve every subdomain", async () => {
        mocks.addresses.mockResolvedValue({ ipv4: [], ipv6: [] });
        const records = await domainService.dnsRecords({
            ...pending,
            computeId: null,
            appDomains: [onCompute("shop.example.com"), onCompute("shop.example.com")],
        } as never);
        expect(records.map(({ type, name }) => `${type} ${name}`)).toEqual([
            "CNAME _acme-challenge.example.com",
            "CNAME shop.example.com",
        ]);
    });

    it("lists a hostname's CNAME before its Compute has an entrance", async () => {
        mocks.addresses.mockResolvedValue({ ipv4: [], ipv6: [] });
        mocks.listedAddresses4Compute.mockResolvedValue([]);
        const records = await domainService.dnsRecords({
            ...pending,
            computeId: null,
            appDomains: [onCompute("www.example.com")],
        } as never);
        expect(records).toMatchObject([
            { name: "_acme-challenge.example.com" },
            { type: "CNAME", name: "www.example.com", value: generatedDomainService.computeTarget("compute-1") },
        ]);
    });

    it("keeps a managed domain's records on a Compute with Servers while another of its Computes has none", async () => {
        mocks.addresses.mockResolvedValue({ ipv4: [], ipv6: [] });
        mocks.listedAddresses4Compute.mockImplementation(async (computeId: string) =>
            computeId === "compute-2" ? [] : ["203.0.113.1"],
        );
        const records = await domainService.dnsRecords({
            ...pending,
            cloudflareZoneId: "zone-1",
            computeId: null,
            appDomains: [onCompute("www.example.com"), onCompute("api.example.com", "compute-2")],
        } as never);
        expect(records.map(({ type, name, value }) => `${type} ${name} ${value}`)).toEqual([
            "CNAME _acme-challenge.example.com a1b2c3.acme.fastploy.app",
            "A www.example.com 203.0.113.1",
        ]);
    });

    it("narrows the records to the ones one App domain needs", async () => {
        mocks.addresses.mockResolvedValue({ ipv4: [], ipv6: [] });
        const listed = {
            ...pending,
            computeId: "compute-1",
            appDomains: [onCompute("shop.example.com"), onCompute("api.example.com", "compute-2")],
        };
        mocks.findListed.mockResolvedValue(listed);
        const names = async (hostname: string) =>
            (await domainService.recordsFor("org-1", "domain-1", hostname)).map(({ name }) => name);
        // The wildcard serves shop; api is on another Compute, so it needs its own record.
        await expect(names("shop.example.com")).resolves.toEqual(["_acme-challenge.example.com", "*.example.com"]);
        await expect(names("api.example.com")).resolves.toEqual(["_acme-challenge.example.com", "api.example.com"]);
        // A verified domain needs no certificate record any more.
        mocks.findListed.mockResolvedValue({ ...listed, status: "VERIFIED" });
        await expect(names("api.example.com")).resolves.toEqual(["api.example.com"]);
        expect(mocks.findListed).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "domain-1", organizationId: "org-1" } }),
        );
    });

    it("serves every subdomain from a Compute, re-pointing managed records or publishing its target, or stops", async () => {
        vi.spyOn(computeService, "requireForOrganization").mockResolvedValue(undefined as never);
        await domainService.serveEverySubdomain("org-1", "domain-1", "compute-2");
        expect(mocks.update).toHaveBeenCalledWith({ where: { id: "domain-1" }, data: { computeId: "compute-2" } });
        expect(mocks.publishTarget).toHaveBeenCalledWith("compute-2");
        expect(mocks.syncManaged).not.toHaveBeenCalled();

        // Hostnames Apps use keep working: each gets its own record.
        mocks.update.mockImplementationOnce(async ({ data }) => ({ ...pending, cloudflareZoneId: "zone-1", ...data }));
        await domainService.serveEverySubdomain("org-1", "domain-1", null);
        expect(mocks.syncManaged).toHaveBeenCalledWith("domain-1");
        expect(mocks.appsWithDomains).not.toHaveBeenCalled();
    });

    it("removes the records it wrote in Cloudflare with the domain", async () => {
        mocks.domains.mockResolvedValue(0);
        mocks.delegationRecord.mockResolvedValue(null);
        await domainService.remove("org-1", "domain-1");
        expect(mocks.releaseManaged).toHaveBeenCalledWith(pending);
        expect(mocks.deleteDomain).toHaveBeenCalledWith({ where: { id: "domain-1" } });
        expect(mocks.forgetSslMode).toHaveBeenLastCalledWith(pending.id);
    });

    it("rewrites the records it owns every 15 minutes during reconciliation", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-09-29T10:00:00Z"));
        const onApps = (...computeIds: string[]) =>
            computeIds.map((computeId) => ({ app: { environment: { computeId } } }));
        mocks.findMany.mockResolvedValue([
            { id: "managed", computeId: null, cloudflareZoneId: "zone-1", appDomains: onApps("compute-1") },
            { id: "manual-1", computeId: "compute-2", cloudflareZoneId: null, appDomains: [] },
            { id: "manual-2", computeId: "compute-2", cloudflareZoneId: null, appDomains: onApps("compute-2") },
            { id: "hostnames", computeId: null, cloudflareZoneId: null, appDomains: onApps("compute-3") },
        ]);
        await domainService.reconcile();
        expect(mocks.syncManaged).toHaveBeenCalledWith("managed");
        // Records kept by hand point at the targets of the wildcard's Compute and of each hostname's.
        expect(mocks.publishTarget.mock.calls).toEqual([["compute-2"], ["compute-3"]]);

        mocks.publishTarget.mockClear();
        await domainService.reconcile();
        expect(mocks.publishTarget).not.toHaveBeenCalled();
        vi.setSystemTime(new Date("2026-09-29T10:16:00Z"));
        await domainService.reconcile();
        expect(mocks.publishTarget).toHaveBeenCalledWith("compute-2");
        vi.useRealTimers();
    });

    it("reports a Cloudflare-proxied hostname as connected rather than wrong", async () => {
        mocks.addresses.mockResolvedValueOnce({ ipv4: ["104.16.5.7"], ipv6: [] });
        const [, traffic] = await domainService.dnsRecords({
            ...pending,
            computeId: "compute-1",
            appDomains: [],
        } as never);
        expect(traffic).toMatchObject({ type: "CNAME", state: "PROXIED" });
    });

    it("verifies once the delegation record is visible, at public DNS or at the domain's own nameservers", async () => {
        mocks.cnames.mockResolvedValueOnce([]);
        await expect(domainService.verify("org-1", "domain-1")).resolves.toMatchObject({
            status: "PENDING",
            statusMessage: "Certificate record not found yet. We'll keep checking.",
        });
        mocks.cnames.mockResolvedValueOnce(["a1b2c3.acme.fastploy.app"]);
        await expect(domainService.verify("org-1", "domain-1")).resolves.toMatchObject({ status: "VERIFIED" });
        expect(mocks.cnames).toHaveBeenCalledWith("_acme-challenge.example.com");

        // Public resolvers still remember the name as missing, but the nameservers already hold it.
        mocks.cnames.mockResolvedValueOnce([]);
        mocks.authoritative.mockResolvedValueOnce(["a1b2c3.acme.fastploy.app"]);
        await expect(domainService.verify("org-1", "domain-1")).resolves.toMatchObject({ status: "VERIFIED" });
        expect(mocks.authoritative).toHaveBeenCalledWith("_acme-challenge.example.com");
    });

    it("checks a domain it manages in Cloudflare by writing its records, never by asking public DNS", async () => {
        const managed = { ...pending, cloudflareZoneId: "zone-1", statusMessage: "Cloudflare refused the token." };
        mocks.findFirst.mockResolvedValue(managed);
        await expect(domainService.verify("org-1", "domain-1")).resolves.toMatchObject({
            statusMessage: "Cloudflare refused the token.",
        });
        expect(mocks.syncManaged).toHaveBeenCalledWith("domain-1");
        expect(mocks.cnames).not.toHaveBeenCalled();
        expect(mocks.update).not.toHaveBeenCalled();
    });

    it("keeps a domain pending when another organization already verified it", async () => {
        mocks.cnames.mockResolvedValue(["a1b2c3.acme.fastploy.app"]);
        mocks.update.mockRejectedValueOnce(
            new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
        );
        await expect(domainService.verify("org-1", "domain-1")).resolves.toMatchObject({
            status: "PENDING",
            statusMessage: expect.stringContaining("Another Organization verified example.com"),
        });
    });

    it("moves a domain to the Organization DNS proves it for once the other's record is gone, and not before", async () => {
        const holder = {
            ...pending,
            id: "domain-2",
            organizationId: "org-2",
            status: "VERIFIED",
            computeId: "compute-2",
        };
        mocks.holder.mockResolvedValue(holder);
        mocks.delegation.mockImplementation(async ({ id }) => ({ label: id }));
        const taken = new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" });

        mocks.cnames.mockResolvedValue(["domain-1.acme.fastploy.app", "domain-2.acme.fastploy.app"]);
        mocks.update.mockRejectedValueOnce(taken);
        await expect(domainService.verify("org-1", "domain-1")).resolves.toMatchObject({ status: "PENDING" });
        expect(mocks.updateManyAppDomains).not.toHaveBeenCalled();

        mocks.cnames.mockResolvedValue(["domain-1.acme.fastploy.app"]);
        mocks.update.mockRejectedValueOnce(taken);
        await expect(domainService.verify("org-1", "domain-1")).resolves.toMatchObject({ status: "VERIFIED" });
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: "domain-2" },
            data: expect.objectContaining({ status: "PENDING", verifiedAt: null }),
        });
        expect(mocks.updateManyAppDomains).toHaveBeenCalledWith({
            where: { domainId: "domain-2" },
            data: expect.objectContaining({ unverifiedIn: "org-2", status: "PENDING_VERIFICATION" }),
        });
        expect(mocks.signalCompute).toHaveBeenCalledWith("compute-2");
    });

    it("stops the holder's hostnames on each Compute that served them when a domain without a wildcard changes hands", async () => {
        mocks.holder.mockResolvedValue({ ...pending, id: "domain-2", organizationId: "org-2", status: "VERIFIED" });
        mocks.delegation.mockImplementation(async ({ id }) => ({ label: id }));
        mocks.appsWithDomains.mockResolvedValue([
            { app: { environment: { computeId: "compute-3" } } },
            { app: { environment: { computeId: "compute-4" } } },
            { app: { environment: { computeId: "compute-3" } } },
        ]);
        mocks.cnames.mockResolvedValue(["domain-1.acme.fastploy.app"]);
        mocks.update.mockRejectedValueOnce(
            new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
        );
        await expect(domainService.verify("org-1", "domain-1")).resolves.toMatchObject({ status: "VERIFIED" });
        expect(mocks.signalCompute.mock.calls.sort()).toEqual([["compute-3"], ["compute-4"]]);
    });

    it("refuses to remove a domain that still has App domains", async () => {
        mocks.domains.mockResolvedValue(2);
        await expect(domainService.remove("org-1", "domain-1")).rejects.toThrow("still has 2 App domains");
    });

    it("picks the most specific domain covering a hostname", async () => {
        mocks.findMany.mockResolvedValue([
            { id: "apex", name: "example.com" },
            { id: "eu", name: "eu.example.com" },
        ]);
        await expect(domainService.findCovering("org-1", "api.eu.example.com")).resolves.toMatchObject({ id: "eu" });
        expect(mocks.findMany).toHaveBeenCalledWith({
            where: { organizationId: "org-1", name: { in: ["api.eu.example.com", "eu.example.com", "example.com"] } },
        });
    });
});

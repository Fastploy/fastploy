const mocks = vi.hoisted(() => ({
    domainFind: vi.fn(),
    domainFindMany: vi.fn(),
    domainUpdate: vi.fn(),
    domainUpdateMany: vi.fn(),
    zoneFor: vi.fn(),
    accessToken: vi.fn(),
    addresses: vi.fn(),
    sslMode: vi.fn(),
    setSslMode: vi.fn(),
    sslAutomaticMode: vi.fn(),
    setSslAutomaticMode: vi.fn(),
    scopedToken: vi.fn(),
    zoneName: vi.fn(),
    zones: [] as { access: () => Promise<unknown> }[],
    commentsAt: vi.fn(),
    deleteRecords: vi.fn(),
    syncRecords: vi.fn(),
    deleteByComment: vi.fn(),
    computeFindMany: vi.fn(),
    lock: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            domain: {
                findUnique: mocks.domainFind,
                findMany: mocks.domainFindMany,
                update: mocks.domainUpdate,
                updateMany: mocks.domainUpdateMany,
            },
            compute: { findMany: mocks.computeFindMany },
        },
    },
}));
vi.mock("../utils/pg-lock.utils", () => ({
    withSessionLock: async (key: string, work: () => Promise<unknown>) => {
        mocks.lock(key);
        return work();
    },
}));
vi.mock("../connections/cloudflare-connection.service", () => ({
    default: { zoneFor: mocks.zoneFor, accessToken: mocks.accessToken, scopedToken: mocks.scopedToken },
}));
vi.mock("../compute/entrance.utils", async (original) => ({
    ...(await original<typeof import("../compute/entrance.utils")>()),
    listedAddresses: mocks.addresses,
}));
vi.mock("../adapters/cloudflare-api.adapter", async (original) => ({
    ...(await original<typeof import("../adapters/cloudflare-api.adapter")>()),
    default: {
        sslMode: mocks.sslMode,
        setSslMode: mocks.setSslMode,
        sslAutomaticMode: mocks.sslAutomaticMode,
        setSslAutomaticMode: mocks.setSslAutomaticMode,
        zoneName: mocks.zoneName,
    },
}));
vi.mock("./acme-delegation.service", () => ({
    default: {
        forDomain: async () => ({ label: "d1" }),
        target: ({ label }: { label: string }) => `${label}.acme.fastploy.app`,
    },
}));
vi.mock("../adapters/cloudflare-dns.adapter", async () => {
    const { ServiceException } = await import("@/shared/model/service.exception.model");
    return {
        CloudflareUnavailableException: class extends ServiceException {},
        CloudflareDnsAdapter: class {
            constructor(access: () => Promise<unknown>) {
                mocks.zones.push({ access });
            }
            commentsAt = mocks.commentsAt;
            deleteRecords = mocks.deleteRecords;
            syncRecords = mocks.syncRecords;
            deleteRecordsByComment = mocks.deleteByComment;
        },
    };
});

import { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import { CloudflareUnavailableException } from "../adapters/cloudflare-dns.adapter";
import { CloudflareGrantRevokedError } from "../adapters/cloudflare-oauth.adapter";
import cloudflareDomainService from "./cloudflare-domain.service";

const managed = {
    id: "domain-1",
    organizationId: "org-1",
    name: "example.com",
    computeId: "compute-1",
    cloudflareZoneId: "zone-1",
    cloudflareZoneName: "example.com",
    cloudflareConnectionId: "connection-1",
    status: "VERIFIED",
    statusMessage: null,
    appDomains: [] as { hostname: string; cloudflareProxied: boolean; app: { environment: { computeId: string } } }[],
};

/** An App domain of an App on the Compute. */
const on = (hostname: string, cloudflareProxied: boolean, computeId = "compute-1") => ({
    hostname,
    cloudflareProxied,
    app: { environment: { computeId } },
});

describe("CloudflareDomainService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.zones.length = 0;
        mocks.accessToken.mockResolvedValue("access-1");
        mocks.addresses.mockResolvedValue(["203.0.113.1", "203.0.113.2"]);
        mocks.domainFind.mockResolvedValue(managed);
        mocks.commentsAt.mockResolvedValue([]);
        mocks.computeFindMany.mockResolvedValue([{ name: "Primary" }]);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    it("adopts a domain whose zone the connection reaches, then writes its records", async () => {
        mocks.zoneFor.mockResolvedValueOnce(undefined);
        await expect(cloudflareDomainService.adopt(managed as never)).resolves.toBe(false);
        mocks.zoneFor.mockRejectedValueOnce(new Error("Cloudflare is down"));
        await expect(cloudflareDomainService.adopt(managed as never)).resolves.toBe(false);
        expect(mocks.domainUpdate).not.toHaveBeenCalled();

        // The zone can be a parent of the domain; its own name is kept.
        mocks.zoneFor.mockResolvedValueOnce({
            zone: { id: "zone-9", name: "Example.com" },
            connectionId: "connection-2",
        });
        await expect(cloudflareDomainService.adopt({ ...managed, name: "app.example.com" } as never)).resolves.toBe(
            true,
        );
        expect(mocks.domainUpdate).toHaveBeenCalledWith({
            where: { id: "domain-1" },
            data: {
                cloudflareZoneId: "zone-9",
                cloudflareZoneName: "example.com",
                cloudflareConnectionId: "connection-2",
            },
        });
        expect(mocks.syncRecords).toHaveBeenCalled();
    });

    it("writes the delegation, a direct wildcard per entrance, proxied hostnames, and the apex and deeper hostnames", async () => {
        mocks.domainFind.mockResolvedValue({
            ...managed,
            appDomains: [
                on("shop.example.com", true),
                on("docs.example.com", false),
                on("example.com", true),
                // Cloudflare's free certificate stops one level down, so a deeper hostname stays direct.
                on("eu.shop.example.com", true),
                on("eu.shop.example.com", false),
            ],
        });
        await cloudflareDomainService.sync("domain-1");

        expect(mocks.accessToken).toHaveBeenCalledWith("connection-1");
        await expect(mocks.zones[0].access()).resolves.toEqual({
            zoneId: "zone-1",
            zoneName: "example.com",
            token: "access-1",
            // DNS-only records with a 60-second TTL, as in the platform zone.
            ttlSeconds: 60,
        });
        const comment = "Fastploy Domain domain-1";
        const addresses = ["203.0.113.1", "203.0.113.2"];
        expect(mocks.syncRecords.mock.calls).toEqual([
            ["CNAME", "_acme-challenge.example.com", ["d1.acme.fastploy.app"], comment, false],
            ["A", "*.example.com", addresses, comment, false],
            ["A", "shop.example.com", addresses, comment, true],
            ["A", "example.com", addresses, comment, true],
            ["A", "eu.shop.example.com", addresses, comment, false],
            ["CNAME", "_acme-challenge.eu.shop.example.com", ["d1.acme.fastploy.app"], comment, false],
        ]);
        // Records of a conflicting type go first; a name holds a CNAME or addresses, not both.
        expect(mocks.deleteRecords).toHaveBeenCalledWith("*.example.com", ["AAAA", "CNAME"]);
        expect(mocks.deleteRecords).toHaveBeenCalledWith("_acme-challenge.example.com", ["A", "AAAA", "TXT"]);
        expect(mocks.deleteByComment).toHaveBeenCalledWith(
            comment,
            new Set([
                "CNAME _acme-challenge.example.com",
                "A *.example.com",
                "A shop.example.com",
                "A example.com",
                "A eu.shop.example.com",
                "CNAME _acme-challenge.eu.shop.example.com",
            ]),
        );
    });

    it("writes each hostname's own records on its App's Compute where the wildcard does not serve it", async () => {
        mocks.addresses.mockImplementation(async (computeId: string) =>
            computeId === "compute-2" ? ["198.51.100.7"] : ["203.0.113.1"],
        );
        mocks.domainFind.mockResolvedValue({
            ...managed,
            computeId: null,
            appDomains: [on("shop.example.com", false), on("api.example.com", false, "compute-2")],
        });
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.syncRecords.mock.calls.map(([type, name, values]) => `${type} ${name} ${values}`)).toEqual([
            "CNAME _acme-challenge.example.com d1.acme.fastploy.app",
            "A shop.example.com 203.0.113.1",
            "A api.example.com 198.51.100.7",
        ]);

        // With every subdomain served from compute-1, shop answers through the wildcard; api, elsewhere, does not.
        mocks.syncRecords.mockClear();
        mocks.domainFind.mockResolvedValue({
            ...managed,
            appDomains: [on("shop.example.com", false), on("api.example.com", false, "compute-2")],
        });
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.syncRecords.mock.calls.map(([type, name]) => `${type} ${name}`)).toEqual([
            "CNAME _acme-challenge.example.com",
            "A *.example.com",
            "A api.example.com",
        ]);
        expect(mocks.addresses.mock.calls.map(([computeId]) => computeId)).toEqual([
            "compute-1",
            "compute-2",
            "compute-1",
            "compute-2",
        ]);
    });

    it("keeps only the delegation without a Compute, and records why a sync failed", async () => {
        mocks.domainFind.mockResolvedValueOnce({ ...managed, computeId: null, statusMessage: "Old problem" });
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.syncRecords.mock.calls.map(([type, name]) => `${type} ${name}`)).toEqual([
            "CNAME _acme-challenge.example.com",
        ]);
        expect(mocks.domainUpdate).toHaveBeenCalledWith({
            where: { id: "domain-1" },
            data: { statusMessage: null, cloudflareRetrying: false },
        });

        mocks.domainFind.mockResolvedValueOnce({ ...managed, cloudflareConnectionId: null });
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.domainUpdate).toHaveBeenLastCalledWith({
            where: { id: "domain-1" },
            data: {
                statusMessage:
                    "Couldn't update the records in Cloudflare. Connect Cloudflare again to manage this domain.",
                cloudflareRetrying: false,
            },
        });

        mocks.domainFind.mockResolvedValueOnce({ ...managed, cloudflareZoneId: null });
        mocks.syncRecords.mockClear();
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.syncRecords).not.toHaveBeenCalled();
    });

    it("removes the address records once the Compute has no entrance, and says why", async () => {
        mocks.addresses.mockResolvedValueOnce([]);
        mocks.domainFind.mockResolvedValueOnce({
            ...managed,
            appDomains: [on("example.com", true), on("eu.shop.example.com", false)],
        });
        await cloudflareDomainService.sync("domain-1");

        const comment = "Fastploy Domain domain-1";
        const delegations = ["CNAME _acme-challenge.example.com", "CNAME _acme-challenge.eu.shop.example.com"];
        expect(mocks.syncRecords.mock.calls.map(([type, name]) => `${type} ${name}`)).toEqual(delegations);
        // The wildcard and hostnames written while it had Servers go with the rest of the domain's records.
        expect(mocks.deleteByComment).toHaveBeenCalledWith(comment, new Set(delegations));
        expect(mocks.domainUpdate).toHaveBeenLastCalledWith({
            where: { id: "domain-1" },
            data: {
                statusMessage:
                    "No Server of the Compute Primary serves web traffic yet, so the names on it have no address records. A Server with the Web traffic role does once it answers on ports 80 and 443 from the internet.",
                cloudflareRetrying: false,
            },
        });
        // One sync of a domain at a time, across the API and the worker.
        expect(mocks.lock).toHaveBeenCalledWith("fastploy:cloudflare-domain:domain-1");
    });

    it("keeps the records of a Compute with Servers while another Compute of the domain has none, and names it", async () => {
        mocks.addresses.mockImplementation(async (computeId: string) =>
            computeId === "compute-2" ? [] : ["203.0.113.1"],
        );
        mocks.computeFindMany.mockResolvedValueOnce([{ name: "Frankfurt" }]);
        mocks.domainFind.mockResolvedValueOnce({
            ...managed,
            computeId: null,
            appDomains: [on("www.example.com", false), on("api.example.com", false, "compute-2")],
        });
        await cloudflareDomainService.sync("domain-1");

        expect(mocks.syncRecords.mock.calls.map(([type, name, values]) => `${type} ${name} ${values}`)).toEqual([
            "CNAME _acme-challenge.example.com d1.acme.fastploy.app",
            "A www.example.com 203.0.113.1",
        ]);
        expect(mocks.computeFindMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: { in: ["compute-2"] } } }),
        );
        expect(mocks.domainUpdate).toHaveBeenLastCalledWith({
            where: { id: "domain-1" },
            data: { statusMessage: expect.stringContaining("the Compute Frankfurt serves"), cloudflareRetrying: false },
        });
    });

    it("leaves the message of a domain another Organization holds, with or without an entrance", async () => {
        const held = "example.com is verified by another Organization.";
        mocks.addresses.mockResolvedValueOnce([]);
        mocks.domainFind.mockResolvedValueOnce({ ...managed, status: "PENDING" });
        // markVerified keeps the domain pending with a held-elsewhere message.
        mocks.domainUpdate.mockResolvedValueOnce({ ...managed, status: "PENDING", statusMessage: held });
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.domainUpdate).toHaveBeenCalledTimes(1);
    });

    it("retries one failure that usually passes before it asks for attention", async () => {
        const retrying =
            "Cloudflare could not take the update just now. The records already there stay as they are, and Fastploy tries again within 15 minutes.";
        mocks.syncRecords.mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.domainUpdate).toHaveBeenLastCalledWith({
            where: { id: "domain-1" },
            data: { statusMessage: `${retrying}\nThe operation was aborted due to timeout`, cloudflareRetrying: true },
        });

        // Failing again, even for the same passing reason, asks for attention.
        mocks.domainFind.mockResolvedValueOnce({ ...managed, statusMessage: retrying });
        mocks.syncRecords.mockRejectedValueOnce(
            new CloudflareUnavailableException("Cloudflare DNS request failed: HTTP 503"),
        );
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.domainUpdate).toHaveBeenLastCalledWith({
            where: { id: "domain-1" },
            data: { statusMessage: `${retrying}\nCloudflare DNS request failed: HTTP 503`, cloudflareRetrying: false },
        });
    });

    it("verifies a pending domain once its records are written, since only its owner can write them", async () => {
        mocks.domainFind.mockResolvedValueOnce({ ...managed, status: "PENDING" });
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.domainUpdate).toHaveBeenCalledWith({
            where: { id: "domain-1" },
            data: expect.objectContaining({ status: "VERIFIED", statusMessage: null }),
        });

        mocks.domainUpdate.mockClear();
        mocks.syncRecords.mockRejectedValueOnce(new Error("Authentication error"));
        mocks.domainFind.mockResolvedValueOnce({ ...managed, status: "PENDING" });
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.domainUpdate).not.toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "VERIFIED" }) }),
        );
    });

    it("leaves names another Fastploy domain manages, and says why", async () => {
        mocks.commentsAt.mockImplementation(async (name: string) =>
            name === "*.example.com" ? ["Fastploy Domain domain-2"] : ["Fastploy Domain domain-1", "Written by hand"],
        );
        await cloudflareDomainService.sync("domain-1");

        expect(mocks.deleteRecords).not.toHaveBeenCalled();
        expect(mocks.syncRecords).not.toHaveBeenCalled();
        expect(mocks.deleteByComment).not.toHaveBeenCalled();
        expect(mocks.domainUpdate).toHaveBeenLastCalledWith({
            where: { id: "domain-1" },
            data: {
                statusMessage:
                    "Couldn't update the records in Cloudflare. *.example.com holds records Fastploy manages for another Organization. Remove the domain there, or delete those records in Cloudflare.",
                cloudflareRetrying: false,
            },
        });
    });

    it("re-points a Compute's managed domains, and detaches them when the Compute goes away", async () => {
        mocks.domainFindMany.mockResolvedValue([{ id: "domain-1" }]);
        await cloudflareDomainService.syncCompute("compute-1");
        const onCompute = {
            OR: [
                { computeId: "compute-1" },
                { appDomains: { some: { app: { environment: { computeId: "compute-1" } } } } },
            ],
        };
        expect(mocks.domainFindMany).toHaveBeenCalledWith({
            where: { cloudflareZoneId: { not: null }, ...onCompute },
            select: { id: true },
        });
        expect(mocks.syncRecords).toHaveBeenCalled();

        await cloudflareDomainService.detachCompute("compute-1");
        expect(mocks.domainFindMany).toHaveBeenLastCalledWith({ where: onCompute, select: { id: true } });
        expect(mocks.domainUpdateMany).toHaveBeenCalledWith({
            where: { computeId: "compute-1" },
            data: { computeId: null },
        });
    });

    it("proxies only what Cloudflare's free certificate covers below the zone, for a domain added under it", async () => {
        const inParent = {
            ...managed,
            name: "app.example.com",
            appDomains: [on("web.app.example.com", true), on("app.example.com", true)],
        };
        mocks.domainFind.mockResolvedValue(inParent);
        await cloudflareDomainService.sync("domain-1");
        const written = (name: string) => mocks.syncRecords.mock.calls.find((call) => call[1] === name);
        // web.app.example.com is two levels below example.com, so it stays direct under the domain's wildcard;
        // app.example.com is one level below and goes through Cloudflare.
        expect(written("web.app.example.com")).toBeUndefined();
        expect(written("*.app.example.com")?.[4]).toBe(false);
        expect(written("app.example.com")?.[4]).toBe(true);

        // In its own zone, the same domain proxies both.
        mocks.syncRecords.mockClear();
        mocks.domainFind.mockResolvedValue({ ...inParent, cloudflareZoneName: "app.example.com" });
        await cloudflareDomainService.sync("domain-1");
        expect(written("web.app.example.com")?.[4]).toBe(true);
    });

    it("reads the zone's name once for a domain managed before Fastploy kept it", async () => {
        mocks.domainFind.mockResolvedValue({
            ...managed,
            cloudflareZoneName: null,
            appDomains: [on("shop.example.com", true)],
        });
        mocks.zoneName.mockResolvedValueOnce("example.com");
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.zoneName).toHaveBeenCalledWith("access-1", "zone-1");
        expect(mocks.domainUpdate).toHaveBeenCalledWith({
            where: { id: "domain-1" },
            data: { cloudflareZoneName: "example.com" },
        });
        // Its proxied hostname stays proxied through the lookup.
        expect(mocks.syncRecords.mock.calls.find((call) => call[1] === "shop.example.com")?.[4]).toBe(true);

        mocks.zoneName.mockClear();
        mocks.domainFind.mockResolvedValue(managed);
        await cloudflareDomainService.sync("domain-1");
        expect(mocks.zoneName).not.toHaveBeenCalled();
    });

    it("releases records with the domain, and reads SSL mode only for managed domains", async () => {
        await cloudflareDomainService.release(managed as never);
        expect(mocks.deleteByComment).toHaveBeenLastCalledWith("Fastploy Domain domain-1");
        mocks.deleteByComment.mockClear();
        await cloudflareDomainService.release({ ...managed, cloudflareZoneId: null } as never);
        expect(mocks.deleteByComment).not.toHaveBeenCalled();

        mocks.sslMode.mockResolvedValueOnce("flexible");
        await expect(cloudflareDomainService.sslReading(managed as never)).resolves.toEqual({
            mode: "flexible",
            refused: false,
        });
        expect(mocks.sslMode).toHaveBeenCalledWith("access-1", "zone-1");
        await expect(
            cloudflareDomainService.sslReading({ ...managed, cloudflareZoneId: null } as never),
        ).resolves.toEqual({ mode: undefined, refused: false });
        cloudflareDomainService.forgetSslMode(managed.id);
        mocks.sslMode.mockRejectedValueOnce(new CloudflareApiError(403, 10000, "missing scope"));
        await expect(cloudflareDomainService.sslReading(managed as never)).resolves.toEqual({
            mode: undefined,
            refused: false,
        });
        cloudflareDomainService.forgetSslMode(managed.id);
    });

    it("says the connection is refused when reading the SSL mode finds Cloudflare refusing it", async () => {
        for (const error of [
            new CloudflareApiError(401, 10000, "Authentication error"),
            new CloudflareGrantRevokedError(),
        ]) {
            mocks.sslMode.mockRejectedValueOnce(error);
            await expect(cloudflareDomainService.sslReading(managed as never)).resolves.toEqual({
                mode: undefined,
                refused: true,
            });
            cloudflareDomainService.forgetSslMode(managed.id);
        }
        // An outage is no refusal: the connection still stands.
        mocks.sslMode.mockRejectedValueOnce(new CloudflareApiError(503, undefined, "HTTP 503"));
        await expect(cloudflareDomainService.sslReading(managed as never)).resolves.toEqual({
            mode: undefined,
            refused: false,
        });
        cloudflareDomainService.forgetSslMode(managed.id);
    });

    it("reuses a zone's SSL mode for 30 seconds, unless the connection changes or it is forgotten", async () => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        mocks.sslMode.mockResolvedValue("full");
        const read = (domain = managed) => cloudflareDomainService.sslReading(domain as never);

        await read();
        await read();
        expect(mocks.sslMode).toHaveBeenCalledOnce();
        await read({ ...managed, cloudflareConnectionId: "connection-2" });
        expect(mocks.sslMode).toHaveBeenCalledTimes(2);
        cloudflareDomainService.forgetSslMode(managed.id);
        await read();
        expect(mocks.sslMode).toHaveBeenCalledTimes(3);
        vi.advanceTimersByTime(30_001);
        await read();
        expect(mocks.sslMode).toHaveBeenCalledTimes(4);
        cloudflareDomainService.forgetSslMode(managed.id);
    });

    it("sets a managed zone to Full (strict) with the scope for it, and reads the zone's mode again afterwards", async () => {
        mocks.scopedToken.mockResolvedValue("access-ssl");
        mocks.accessToken.mockResolvedValue("access-1");
        mocks.sslAutomaticMode.mockResolvedValue("custom");
        const sibling = { ...managed, id: "domain-sibling", name: "shop.example.com" };
        mocks.sslMode.mockResolvedValue("flexible");
        await expect(cloudflareDomainService.sslReading(managed as never)).resolves.toMatchObject({ mode: "flexible" });
        await expect(cloudflareDomainService.sslReading(sibling as never)).resolves.toMatchObject({ mode: "flexible" });
        await cloudflareDomainService.setStrictSsl(managed as never);
        expect(mocks.scopedToken).toHaveBeenCalledWith("connection-1", "zone-settings.write");
        expect(mocks.setSslAutomaticMode).not.toHaveBeenCalled();
        expect(mocks.setSslMode).toHaveBeenCalledWith("access-ssl", "zone-1", "strict");
        // Every domain of the zone reads the new mode, not only the one the fix came from.
        mocks.sslMode.mockResolvedValue("strict");
        await expect(cloudflareDomainService.sslReading(managed as never)).resolves.toMatchObject({ mode: "strict" });
        await expect(cloudflareDomainService.sslReading(sibling as never)).resolves.toMatchObject({ mode: "strict" });

        // A refusal still drops the reading, since Cloudflare may have changed the mode before it answered.
        mocks.setSslMode.mockRejectedValueOnce(new CloudflareApiError(403, 10000, "Authentication error"));
        await expect(cloudflareDomainService.setStrictSsl(managed as never)).rejects.toThrow(
            "Cloudflare request failed (HTTP 403, code 10000): Authentication error",
        );
        await expect(
            cloudflareDomainService.setStrictSsl({ ...managed, cloudflareZoneId: null } as never),
        ).rejects.toThrow("Fastploy does not manage this domain's records in Cloudflare.");
    });

    it("moves a zone off Automatic SSL/TLS before it sets Full (strict)", async () => {
        mocks.scopedToken.mockResolvedValue("access-ssl");
        mocks.sslAutomaticMode.mockResolvedValueOnce("auto");
        const order: string[] = [];
        mocks.setSslAutomaticMode.mockImplementationOnce(async () => order.push("custom"));
        mocks.setSslMode.mockImplementationOnce(async () => order.push("strict"));
        await cloudflareDomainService.setStrictSsl(managed as never);
        expect(mocks.setSslAutomaticMode).toHaveBeenCalledWith("access-ssl", "zone-1", "custom");
        expect(order).toEqual(["custom", "strict"]);

        // A setting Cloudflare would not show leaves the automatic mode alone.
        mocks.sslAutomaticMode.mockRejectedValueOnce(new CloudflareApiError(403, 10000, undefined));
        await cloudflareDomainService.setStrictSsl(managed as never);
        expect(mocks.setSslAutomaticMode).toHaveBeenCalledOnce();
        expect(mocks.setSslMode).toHaveBeenCalledTimes(2);
    });

    it("adopts every unmanaged domain of the Organization", async () => {
        mocks.domainFindMany.mockResolvedValue([managed, { ...managed, id: "domain-2", name: "other.com" }]);
        mocks.zoneFor.mockResolvedValue(undefined);
        await cloudflareDomainService.adoptAll("org-1");
        expect(mocks.domainFindMany).toHaveBeenCalledWith({
            where: { organizationId: "org-1", cloudflareZoneId: null },
        });
        expect(mocks.zoneFor.mock.calls).toEqual([
            ["org-1", "example.com"],
            ["org-1", "other.com"],
        ]);
    });
});

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGenerationTwoCompute } from "@/__tests__/agent-identity-test.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import entranceService from "@/server/compute/entrance.service";
import cloudflareConnectionService from "@/server/connections/cloudflare-connection.service";
import acmeDelegationService from "@/server/domains/acme-delegation.service";
import generatedDomainService from "@/server/domains/generated-domain.service";

const PLATFORM_ZONE = "0123456789abcdef0123456789abcdef";
const CUSTOMER_ZONE = "customer-zone";

type DnsRecord = {
    id: string;
    zone: string;
    type: string;
    name: string;
    content: string;
    proxied: boolean;
    ttl: number;
    comment: string;
};

/** The query parameters a list of DNS records filters by, and the field each names. */
const LIST_FILTERS = [
    ["type", "type"],
    ["name", "name"],
    ["comment.exact", "comment"],
] as const;

/**
 * Cloudflare's DNS API at its boundary: the records of each zone, listed by type, name and comment, created, changed
 * and deleted as the adapter asks.
 */
function fakeCloudflare() {
    const records: DnsRecord[] = [];
    const writes: string[] = [];
    const reply = (result: unknown) =>
        new Response(JSON.stringify({ success: true, result, result_info: { page: 1, total_pages: 1 } }));
    /** The zone's records of the type, name and comment a list asks for, each when it asks for it. */
    const listed = (zone: string, search: URLSearchParams) =>
        records.filter(
            (record) =>
                record.zone === zone &&
                LIST_FILTERS.every(
                    ([parameter, field]) => !search.get(parameter) || record[field] === search.get(parameter),
                ),
        );
    const created = (zone: string, init: RequestInit | undefined) => {
        const body = JSON.parse(String(init?.body)) as Omit<DnsRecord, "id" | "zone">;
        const record = { ...body, id: crypto.randomUUID(), zone };
        records.push(record);
        return record;
    };
    /** A DELETE deletes the record, a PATCH or PUT changes its fields. */
    const changed = (method: string, id: string | undefined, init: RequestInit | undefined) => {
        const index = records.findIndex((record) => record.id === id);
        if (method === "DELETE") records.splice(index, 1);
        else Object.assign(records[index] ?? {}, JSON.parse(String(init?.body)));
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        const [, zone, id] = url.pathname.match(/^\/client\/v4\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/) ?? [];
        if (url.host !== "api.cloudflare.com" || !zone) throw new Error(`Unexpected request to ${url.toString()}`);
        const method = init?.method ?? "GET";
        if (method === "GET") return reply(listed(zone, url.searchParams));
        writes.push(`${method} ${zone}`);
        if (method === "POST") return reply(created(zone, init));
        changed(method, id, init);
        return reply({ id });
    });
    /** Each A record of a zone as "name ttl value", sorted. */
    const addressRecords = (zone: string) =>
        records
            .filter((record) => record.zone === zone && record.type === "A")
            .map(({ name, ttl, content, proxied }) => `${name} ${ttl} ${content}${proxied ? " proxied" : ""}`)
            .sort();
    return { writes, addressRecords };
}

describe("Entrances and their DNS with PostgreSQL", () => {
    createPrismaTestContext("entrances");
    let tokenDirectory: string;
    let cloudflare: ReturnType<typeof fakeCloudflare>;

    beforeAll(async () => {
        tokenDirectory = await mkdtemp(join(tmpdir(), "fp-entrances-"));
        const tokenFile = join(tokenDirectory, "token");
        await writeFile(tokenFile, "platform-token-0123456789");
        await chmod(tokenFile, 0o600);
        vi.stubEnv("FP_CLOUDFLARE_DNS_API_TOKEN_FILE", tokenFile);
    });
    afterAll(async () => {
        vi.unstubAllEnvs();
        await rm(tokenDirectory, { recursive: true, force: true });
    });

    beforeEach(() => {
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_CLOUDFLARE_ZONE_ID", PLATFORM_ZONE);
        cloudflare = fakeCloudflare();
        vi.spyOn(cloudflareConnectionService, "accessToken").mockResolvedValue("customer-token");
        vi.spyOn(acmeDelegationService, "forDomain").mockResolvedValue({ label: "d1" } as never);
    });
    afterEach(() => vi.restoreAllMocks());

    /** A runtime Compute with an entrance at each address, a Build Server, and a domain in a connected zone. */
    async function computeWithEntrances(addresses: string[], now: Date) {
        const { organization, compute } = await createGenerationTwoCompute("entrances");
        const servers: Record<string, string> = {};
        const add = async (name: string, address: string, roles: string[]) => {
            const server = await dataAccess.client.computeNode.create({
                data: {
                    computeId: compute.id,
                    name,
                    generation: 2,
                    status: "ACTIVE",
                    roles,
                    identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                    sealingPublicKey: `age1${crypto.randomUUID()}`,
                    capabilities: ["proxy", "workloads"],
                    proxyAppliedRevision: "sha256:first",
                },
            });
            await dataAccess.client.agentSession.create({
                data: {
                    id: crypto.randomUUID(),
                    serverId: server.id,
                    gatewayInstance: "gateway-1",
                    gatewayUrl: "http://127.0.0.1:1",
                    protocol: 1,
                    capabilities: ["proxy", "workloads"],
                    agentVersion: "0.9.0",
                    connectedAt: now,
                    renewedAt: now,
                },
            });
            await probe(server.id, address, true, new Date(now.getTime() - 60_000));
            servers[name] = server.id;
        };
        for (const [index, address] of addresses.entries())
            await add(`web-${index + 1}`, address, ["general", "ingress"]);
        await add("builder", "203.0.113.99", ["build"]);
        const connection = await dataAccess.client.cloudflareConnection.create({
            data: {
                organizationId: organization.id,
                accountIds: ["account-1"],
                encryptedAccessToken: "unused",
                accessTokenExpiresAt: now,
                encryptedRefreshToken: "unused",
                scopes: ["dns.write"],
            },
        });
        await dataAccess.client.domain.create({
            data: {
                organizationId: organization.id,
                name: "example.com",
                computeId: compute.id,
                status: "VERIFIED",
                cloudflareZoneId: CUSTOMER_ZONE,
                cloudflareZoneName: "example.com",
                cloudflareConnectionId: connection.id,
            },
        });
        return { computeId: compute.id, servers };
    }

    /** One round of the outside probe that tried TCP 80 and 443 at `address`. */
    async function probe(serverId: string, address: string, open: boolean, sentAt: Date) {
        await dataAccess.client.serverReachabilityProbe.create({
            data: { nonce: crypto.randomUUID(), address, serverId, sentAt, tcp80: open, tcp443: open },
        });
    }

    it("lists only passing entrances in the platform zone and in a connected zone, DNS-only with a 60 s TTL", async () => {
        const now = new Date();
        const { computeId } = await computeWithEntrances(["203.0.113.1", "203.0.113.2"], now);

        await entranceService.publish(computeId, now);

        const domain = await generatedDomainService.computeDomain(computeId);
        const target = generatedDomainService.computeTarget(computeId);
        expect(cloudflare.addressRecords(PLATFORM_ZONE)).toEqual(
            [
                `*.${domain} 60 203.0.113.1`,
                `*.${domain} 60 203.0.113.2`,
                `${target} 60 203.0.113.1`,
                `${target} 60 203.0.113.2`,
            ].sort(),
        );
        expect(cloudflare.addressRecords(CUSTOMER_ZONE)).toEqual([
            "*.example.com 60 203.0.113.1",
            "*.example.com 60 203.0.113.2",
        ]);
        const compute = await dataAccess.client.compute.findUniqueOrThrow({ where: { id: computeId } });
        expect(compute).toMatchObject({
            entranceAddresses: ["203.0.113.1", "203.0.113.2"],
            entranceDnsPending: false,
        });
        const listed = await dataAccess.client.computeNode.findMany({
            where: { computeId },
            select: { name: true, entranceAddress: true },
            orderBy: { name: "asc" },
        });
        expect(listed).toEqual([
            { name: "builder", entranceAddress: null },
            { name: "web-1", entranceAddress: "203.0.113.1" },
            { name: "web-2", entranceAddress: "203.0.113.2" },
        ]);

        // Nothing changed, so nothing is written again.
        const writes = cloudflare.writes.length;
        await entranceService.publish(computeId, now);
        expect(cloudflare.writes).toHaveLength(writes);
    });

    it("takes a failing entrance out of DNS, and lets it go once resolvers forgot it", async () => {
        const now = new Date();
        const { computeId, servers } = await computeWithEntrances(["203.0.113.1", "203.0.113.2"], now);
        await entranceService.publish(computeId, now);
        const leaving = servers["web-2"] as string;

        // The outside probe no longer reaches port 443 on web-2.
        await probe(leaving, "203.0.113.2", false, now);
        await entranceService.publish(computeId, now);

        expect(cloudflare.addressRecords(CUSTOMER_ZONE)).toEqual(["*.example.com 60 203.0.113.1"]);
        expect(await entranceService.mayLeave(leaving, now)).toBe(false);
        expect(await entranceService.mayLeave(leaving, new Date(now.getTime() + 89_000))).toBe(false);
        const later = new Date(now.getTime() + 90_000);
        expect(await entranceService.mayLeave(leaving, later)).toBe(true);

        await entranceService.reconcile(later);
        expect(
            await dataAccess.client.computeNode.findUniqueOrThrow({
                where: { id: leaving },
                select: { entranceAddress: true, entranceLeftAt: true },
            }),
        ).toEqual({ entranceAddress: null, entranceLeftAt: null });
    });

    it("keeps what DNS lists when every entrance fails at once, and lets the last one go without waiting", async () => {
        const now = new Date();
        const { computeId, servers } = await computeWithEntrances(["203.0.113.1"], now);
        await entranceService.publish(computeId, now);
        const only = servers["web-1"] as string;

        await dataAccess.client.agentSession.updateMany({ where: { serverId: only }, data: { closedAt: now } });
        await entranceService.publish(computeId, new Date(now.getTime() + 60_000));

        expect(cloudflare.addressRecords(CUSTOMER_ZONE)).toEqual(["*.example.com 60 203.0.113.1"]);
        // No other entrance takes its visitors, so a restart or cleanup need not wait for DNS.
        expect(await entranceService.mayLeave(only, now)).toBe(true);
    });

    it("publishes again what the platform zone did not take", async () => {
        const now = new Date();
        const { computeId } = await computeWithEntrances(["203.0.113.1"], now);
        vi.spyOn(generatedDomainService, "republishCompute").mockRejectedValueOnce(new Error("Cloudflare is down"));

        await expect(entranceService.publish(computeId, now)).rejects.toThrow("Cloudflare is down");
        expect(
            await dataAccess.client.compute.findUniqueOrThrow({
                where: { id: computeId },
                select: { entranceDnsPending: true },
            }),
        ).toEqual({ entranceDnsPending: true });

        await entranceService.reconcile(now);
        const domain = await generatedDomainService.computeDomain(computeId);
        expect(cloudflare.addressRecords(PLATFORM_ZONE)).toContain(`*.${domain} 60 203.0.113.1`);
    });
});

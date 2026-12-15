import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";

const dns = vi.hoisted(() => ({
    cnames: vi.fn(async (): Promise<string[]> => []),
    addresses: vi.fn(async () => ({ ipv4: [] as string[], ipv6: [] as string[] })),
    authoritativeCnames: vi.fn(async (): Promise<string[] | undefined> => undefined),
}));
vi.mock("@/server/adapters/domain-dns.adapter", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/adapters/domain-dns.adapter")>()),
    default: dns,
}));

import { CloudflareDnsAdapter } from "@/server/adapters/cloudflare-dns.adapter";
import cloudflareConnectionService from "@/server/connections/cloudflare-connection.service";
import appDomainService from "@/server/domains/app-domain.service";
import certificateService from "@/server/domains/certificate.service";
import cloudflareDomainService from "@/server/domains/cloudflare-domain.service";
import domainService from "@/server/domains/domain.service";
import generatedDomainService from "@/server/domains/generated-domain.service";
import routeAccessService from "@/server/domains/route-access.service";
import type { UserSession } from "@/shared/model/sim-session.model";

describe("domains and App domains", () => {
    const ctx = createPrismaTestContext("domains-and-domains");

    beforeEach(() => {
        // Challenge delegation lives in the platform zone, so domains need it configured.
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.app");
        vi.stubEnv("FP_ENCRYPTION_KEY", "k".repeat(64));
        vi.stubEnv("BETTER_AUTH_SECRET", "a-long-isolated-better-auth-testing-secret-123456");
        // The Compute target lives in the platform's own DNS zone, which tests do not reach.
        vi.spyOn(generatedDomainService, "publishComputeTarget").mockResolvedValue();
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    async function organizationWithApp(label: string) {
        const { organization, compute } = await createTestOrganizationAndCompute(label);
        const { project, environment } = await createTestProjectAndEnvironment(label, organization.id, compute.id);
        const app = await ctx.getDataAccess().client.app.create({
            data: {
                name: `${label} App`,
                projectId: project.id,
                environmentId: environment.id,
                appPorts: { create: { port: 80 } },
            },
        });
        return { organization, app };
    }

    it("lets several organizations add a domain but only one prove it", async () => {
        const first = await organizationWithApp("first");
        const second = await organizationWithApp("second");
        const domains = await Promise.all(
            [first, second].map(({ organization }) => domainService.add(organization.id, "example.com")),
        );
        const targets = await Promise.all(domains.map((domain) => domainService.delegationTarget(domain)));
        dns.cnames.mockImplementation(async () => targets);

        await expect(domainService.verify(first.organization.id, domains[0].id)).resolves.toMatchObject({
            status: "VERIFIED",
        });
        await expect(domainService.verify(second.organization.id, domains[1].id)).resolves.toMatchObject({
            status: "PENDING",
            statusMessage: expect.stringContaining("Another Organization verified example.com"),
        });
    });

    it("serves App domains below a pending domain, waiting for verification, and keeps the domain while App domains use it", async () => {
        const { organization, app } = await organizationWithApp("domains");
        const domain = await domainService.add(organization.id, "shop.example");
        const appDomain = await appDomainService.save(organization.id, {
            appId: app.id,
            hostname: "www.shop.example",
            pathPrefix: "/",
            port: 80,
        });
        expect(appDomain.domainId).toBe(domain.id);
        // Every record the hostname needs, at once: the certificate record and the one for traffic.
        const target = await domainService.delegationTarget(domain);
        await expect(appDomainService.sync(appDomain.id)).resolves.toMatchObject({
            status: "PENDING_VERIFICATION",
            statusMessage: expect.stringContaining(
                `Waiting for DNS records. Add these records at your DNS provider: CNAME _acme-challenge.shop.example → ${target}; CNAME www.shop.example → compute-`,
            ),
        });
        await expect(
            appDomainService.save(organization.id, {
                appId: app.id,
                hostname: "www.shop.example",
                pathPrefix: "/",
                port: 80,
            }),
        ).rejects.toThrow("already in use");
        await expect(domainService.remove(organization.id, domain.id)).rejects.toThrow("still has 1 App domain");
    });

    /** The Organization's Domain, with an App domain on its App. */
    async function withAppDomain(label: string, name: string, hostname: string) {
        const { organization, app } = await organizationWithApp(label);
        const domain = await domainService.add(organization.id, name);
        const save = (patch: object = {}) =>
            appDomainService.save(organization.id, { appId: app.id, hostname, pathPrefix: "/", port: 80, ...patch });
        const appDomain = await save();
        return { organization, app, domain, appDomain, save, target: await domainService.delegationTarget(domain) };
    }

    it("reserves a hostname only for the Organization that verified its domain", async () => {
        const first = await withAppDomain("early", "shop.example", "www.shop.example");
        // The domain's owner comes second, and is in nobody's way before either verifies.
        const owner = await withAppDomain("owner", "shop.example", "www.shop.example");
        dns.cnames.mockImplementation(async () => [owner.target]);
        await expect(domainService.verify(owner.organization.id, owner.domain.id)).resolves.toMatchObject({
            status: "VERIFIED",
        });
        expect(await appDomainService.sync(owner.appDomain.id)).toMatchObject({ unverifiedIn: "" });

        expect(await appDomainService.sync(first.appDomain.id)).toMatchObject({
            unverifiedIn: first.organization.id,
            status: "PENDING_VERIFICATION",
            statusMessage: expect.stringContaining("Another Organization uses www.shop.example through shop.example"),
        });
        await expect(first.save({ pathPrefix: "/api" })).rejects.toThrow("Another Organization uses www.shop.example");
    });

    it("gives a hostname two verified domains cover to one of them", async () => {
        const parent = await withAppDomain("parent", "shop.example", "eu.shop.example");
        const child = await withAppDomain("child", "eu.shop.example", "eu.shop.example");
        dns.cnames.mockImplementation(async () => [parent.target, child.target]);
        for (const { organization, domain } of [parent, child]) await domainService.verify(organization.id, domain.id);

        const synced = await Promise.all([parent, child].map(({ appDomain }) => appDomainService.sync(appDomain.id)));

        expect(synced.filter(({ unverifiedIn }) => unverifiedIn === "")).toHaveLength(1);
        const refused = synced.filter(({ statusMessage }) => statusMessage?.startsWith("Another Organization uses"));
        expect(refused).toMatchObject([{ status: "ERROR" }]);
    });

    it("moves a domain's hostnames to the Organization that proves it after it changed hands", async () => {
        const before = await withAppDomain("before", "shop.example", "www.shop.example");
        dns.cnames.mockImplementation(async () => [before.target]);
        await domainService.verify(before.organization.id, before.domain.id);
        await appDomainService.sync(before.appDomain.id);

        const { organization, app } = await organizationWithApp("after");
        const domain = await domainService.add(organization.id, "shop.example");
        const target = await domainService.delegationTarget(domain);
        dns.cnames.mockImplementation(async () => [target]);
        await expect(domainService.verify(organization.id, domain.id)).resolves.toMatchObject({ status: "VERIFIED" });
        const saved = await appDomainService.save(organization.id, {
            appId: app.id,
            hostname: "www.shop.example",
            pathPrefix: "/",
            port: 80,
        });
        expect(saved.unverifiedIn).toBe("");
        const client = ctx.getDataAccess().client;
        expect(await client.domain.findUniqueOrThrow({ where: { id: before.domain.id } })).toMatchObject({
            status: "PENDING",
            statusMessage: expect.stringContaining("Another Organization verified shop.example"),
        });
        expect(await client.appDomain.findUniqueOrThrow({ where: { id: before.appDomain.id } })).toMatchObject({
            unverifiedIn: before.organization.id,
            status: "PENDING_VERIFICATION",
        });
    });

    it("keeps every App domain of a hostname in one Environment", async () => {
        const { organization, app, save } = await withAppDomain("placed", "shop.example", "www.shop.example");
        const client = ctx.getDataAccess().client;
        const { computeId } = await client.environment.findUniqueOrThrow({ where: { id: app.environmentId } });
        const { project, environment } = await createTestProjectAndEnvironment("more", organization.id, computeId);
        const other = await client.app.create({
            data: { name: "Other", projectId: project.id, environmentId: environment.id },
        });
        await expect(save({ appId: other.id, pathPrefix: "/api" })).rejects.toThrow("another Environment");
        await expect(save({ pathPrefix: "/api" })).resolves.toMatchObject({ pathPrefix: "/api" });
    });

    it("signs people in with their team only to hostnames the App serves", async () => {
        const { organization, app, domain, appDomain, target } = await withAppDomain(
            "team",
            "shop.example",
            "www.shop.example",
        );
        await ctx.getDataAccess().client.app.update({ where: { id: app.id }, data: { protection: "TEAM" } });
        const session = { userId: "ada", organizationId: organization.id, organizationRole: "owner" } as UserSession;
        const signIn = () => routeAccessService.signIn(session, app.id, "https://www.shop.example/orders");
        await expect(signIn()).rejects.toThrow("This domain does not use team login.");
        dns.cnames.mockImplementation(async () => [target]);
        await domainService.verify(organization.id, domain.id);
        await appDomainService.sync(appDomain.id);
        expect(new URL(await signIn()).hostname).toBe("www.shop.example");
    });

    it("serves each hostname on its own App's Compute, and every subdomain only when asked", async () => {
        const { organization, app } = await organizationWithApp("placement");
        const client = ctx.getDataAccess().client;
        const { computeId } = await client.environment.findUniqueOrThrow({ where: { id: app.environmentId } });
        const domain = await domainService.add(organization.id, "shop.example");
        await appDomainService.save(organization.id, {
            appId: app.id,
            hostname: "www.shop.example",
            pathPrefix: "/",
            port: 80,
        });

        const elsewhere = await client.compute.create({
            data: { organizationId: organization.id, name: "Frankfurt", status: "READY" },
        });
        const { project, environment } = await createTestProjectAndEnvironment("other", organization.id, elsewhere.id);
        const other = await client.app.create({
            data: {
                name: "Other",
                projectId: project.id,
                environmentId: environment.id,
                appPorts: { create: { port: 80 } },
            },
        });
        await expect(
            appDomainService.save(organization.id, {
                appId: other.id,
                hostname: "api.shop.example",
                pathPrefix: "/",
                port: 80,
            }),
        ).resolves.toMatchObject({ hostname: "api.shop.example", domainId: domain.id });
        // Hostnames choose no Compute for the domain: every subdomain stays off.
        expect((await client.domain.findUniqueOrThrow({ where: { id: domain.id } })).computeId).toBeNull();

        await expect(
            domainService.serveEverySubdomain(organization.id, domain.id, elsewhere.id),
        ).resolves.toMatchObject({ computeId: elsewhere.id });
        await expect(domainService.serveEverySubdomain(organization.id, domain.id, null)).resolves.toMatchObject({
            computeId: null,
        });
        expect(computeId).not.toBe(elsewhere.id);
    });

    it("gives each hostname of a domain without a wildcard its own Cloudflare record and a certificate on its Compute", async () => {
        const { organization, app } = await organizationWithApp("records");
        const client = ctx.getDataAccess().client;
        const { computeId } = await client.environment.findUniqueOrThrow({ where: { id: app.environmentId } });
        const elsewhere = await client.compute.create({
            data: { organizationId: organization.id, name: "Frankfurt", status: "READY" },
        });
        const { project, environment } = await createTestProjectAndEnvironment("api", organization.id, elsewhere.id);
        const api = await client.app.create({
            data: {
                name: "Api",
                projectId: project.id,
                environmentId: environment.id,
                appPorts: { create: { port: 80 } },
            },
        });
        const domain = await domainService.add(organization.id, "shop.example");
        for (const [appId, hostname] of [
            [app.id, "www.shop.example"],
            [api.id, "api.eu.shop.example"],
        ])
            await appDomainService.save(organization.id, { appId, hostname, pathPrefix: "/", port: 80 });
        await client.compute.update({ where: { id: computeId }, data: { entranceAddresses: ["203.0.113.10"] } });
        await client.compute.update({ where: { id: elsewhere.id }, data: { entranceAddresses: ["198.51.100.20"] } });
        const connection = await client.cloudflareConnection.create({
            data: {
                organizationId: organization.id,
                encryptedAccessToken: "",
                encryptedRefreshToken: "",
                accessTokenExpiresAt: new Date(),
                accountIds: ["account-1"],
                scopes: [],
            },
        });
        await client.domain.update({
            where: { id: domain.id },
            data: {
                cloudflareZoneId: "zone-1",
                cloudflareZoneName: "shop.example",
                cloudflareConnectionId: connection.id,
            },
        });
        vi.spyOn(cloudflareConnectionService, "accessToken").mockResolvedValue("token");
        vi.spyOn(CloudflareDnsAdapter.prototype, "commentsAt").mockResolvedValue([]);
        vi.spyOn(CloudflareDnsAdapter.prototype, "deleteRecords").mockResolvedValue();
        vi.spyOn(CloudflareDnsAdapter.prototype, "deleteRecordsByComment").mockResolvedValue();
        const written = vi.spyOn(CloudflareDnsAdapter.prototype, "syncRecords").mockResolvedValue();

        await cloudflareDomainService.sync(domain.id);

        const records = written.mock.calls.map(([type, name, values]) => `${type} ${name} ${values.join(",")}`).sort();
        const target = await domainService.delegationTarget(domain);
        expect(records).toEqual([
            `A api.eu.shop.example 198.51.100.20`,
            `A www.shop.example 203.0.113.10`,
            `CNAME _acme-challenge.api.eu.shop.example ${target}`,
            `CNAME _acme-challenge.shop.example ${target}`,
        ]);
        expect(await client.domain.findUniqueOrThrow({ where: { id: domain.id } })).toMatchObject({
            status: "VERIFIED",
            computeId: null,
        });
        const names = async (id: string) => (await certificateService.wantedFor(id)).slice(1).map((c) => c.names);
        await expect(names(computeId)).resolves.toEqual([["*.shop.example", "shop.example"]]);
        await expect(names(elsewhere.id)).resolves.toEqual([
            ["*.shop.example", "shop.example"],
            ["api.eu.shop.example"],
        ]);

        // Two syncs at once, as the API and the worker may start: the second reads nothing until the first is done,
        // so it never deletes a record the first just wrote.
        const reads = vi.spyOn(CloudflareDnsAdapter.prototype, "commentsAt").mockClear().mockResolvedValue([]);
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const sweeps = vi
            .spyOn(CloudflareDnsAdapter.prototype, "deleteRecordsByComment")
            .mockClear()
            .mockImplementationOnce(() => gate)
            .mockResolvedValue();
        const both = Promise.all([cloudflareDomainService.sync(domain.id), cloudflareDomainService.sync(domain.id)]);
        await vi.waitFor(() => expect(sweeps).toHaveBeenCalledTimes(1));
        // One read per name it writes, the first sync's alone.
        const readByFirst = records.length;
        expect(reads).toHaveBeenCalledTimes(readByFirst);
        release();
        await both;
        expect(reads).toHaveBeenCalledTimes(readByFirst * 2);
    });

    it("names each Compute after its Organization and keeps generated domains one label below it", async () => {
        const first = await organizationWithApp("twin");
        const second = await organizationWithApp("twin");
        const firstCompute = (
            await ctx.getDataAccess().client.environment.findUniqueOrThrow({
                where: { id: first.app.environmentId },
            })
        ).computeId;
        const secondCompute = (
            await ctx.getDataAccess().client.environment.findUniqueOrThrow({
                where: { id: second.app.environmentId },
            })
        ).computeId;

        const domains = await Promise.all(
            [firstCompute, secondCompute].map((id) => generatedDomainService.computeDomain(id)),
        );
        // Two Organizations of one name: the unique label goes to whichever asked first.
        expect(domains.sort()).toEqual(["twin-organization-2.fastploy.app", "twin-organization.fastploy.app"]);
        await expect(generatedDomainService.computeDomain(firstCompute)).resolves.toBe(
            await generatedDomainService.computeDomain(firstCompute),
        );

        const own = await generatedDomainService.computeDomain(firstCompute);
        const other = await generatedDomainService.computeDomain(secondCompute);
        const appDomain = await appDomainService.assignGeneratedDomain(first.organization.id, first.app.id);
        expect(appDomain).toMatchObject({ hostname: `twin-app.${own}`, domainId: null });
        await expect(appDomainService.availableGeneratedLabel(firstCompute, "twin App")).resolves.toBe("twin-app-2");
        await expect(
            appDomainService.save(first.organization.id, {
                appId: first.app.id,
                hostname: `web.${other}`,
                pathPrefix: "/",
                port: 80,
            }),
        ).rejects.toThrow(`one name below ${own}`);
    });
});

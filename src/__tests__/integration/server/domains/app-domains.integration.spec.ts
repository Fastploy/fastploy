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

import appDomainService from "@/server/domains/app-domain.service";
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
            [first, second].map(({ organization }) => domainService.add(organization.id, "example.com", null)),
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
        const domain = await domainService.add(organization.id, "shop.example", null);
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
                `Waiting for DNS records. Add these records at your DNS provider: CNAME _acme-challenge.shop.example → ${target}; CNAME *.shop.example → compute-`,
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
        const domain = await domainService.add(organization.id, name, null);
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
        const domain = await domainService.add(organization.id, "shop.example", null);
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

    it("sends a domain without a Compute to its first App domain's, and refuses App domains on other Compute", async () => {
        const { organization, app } = await organizationWithApp("placement");
        const client = ctx.getDataAccess().client;
        const { computeId } = await client.environment.findUniqueOrThrow({ where: { id: app.environmentId } });
        const domain = await domainService.add(organization.id, "shop.example", null);
        await appDomainService.save(organization.id, {
            appId: app.id,
            hostname: "www.shop.example",
            pathPrefix: "/",
            port: 80,
        });
        expect((await client.domain.findUniqueOrThrow({ where: { id: domain.id } })).computeId).toBe(computeId);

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
        ).rejects.toThrow("shop.example sends its App domains to placement Compute, not to this App's Compute.");
        expect(await client.appDomain.count({ where: { hostname: "api.shop.example" } })).toBe(0);

        // Nor does the domain leave the Compute its routed App runs on, or point at none while it routes.
        await expect(domainService.setCompute(organization.id, domain.id, elsewhere.id)).rejects.toThrow(
            `shop.example still has domains on Apps on another Compute: www.shop.example (${app.name}).`,
        );
        await expect(domainService.setCompute(organization.id, domain.id, null)).rejects.toThrow(
            `shop.example still has domains on Apps: www.shop.example (${app.name}).`,
        );
        expect((await client.domain.findUniqueOrThrow({ where: { id: domain.id } })).computeId).toBe(computeId);
        await expect(domainService.setCompute(organization.id, domain.id, computeId)).resolves.toMatchObject({
            computeId,
        });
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

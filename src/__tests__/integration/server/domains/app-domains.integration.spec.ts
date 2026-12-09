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

describe("domains and App domains", () => {
    const ctx = createPrismaTestContext("domains-and-domains");

    beforeEach(() => {
        // Challenge delegation lives in the platform zone, so domains need it configured.
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.app");
        vi.stubEnv("FP_ENCRYPTION_KEY", "k".repeat(64));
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
            statusMessage: expect.stringContaining("another organization"),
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

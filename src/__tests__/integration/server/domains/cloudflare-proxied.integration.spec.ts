import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import { proxiedZonesOf } from "@/server/domains/cloudflare-proxied.utils";

describe("An App's proxied hostnames with PostgreSQL", () => {
    createPrismaTestContext("cloudflare-proxied");

    async function app() {
        const { organization, compute } = await createTestOrganizationAndCompute("proxied");
        const { project, environment } = await createTestProjectAndEnvironment("proxied", organization.id, compute.id);
        const created = await dataAccess.client.app.create({
            data: { name: "Web", projectId: project.id, environmentId: environment.id },
        });
        const connection = await dataAccess.client.cloudflareConnection.create({
            data: {
                organizationId: organization.id,
                accountIds: ["account-1"],
                encryptedAccessToken: "x",
                accessTokenExpiresAt: new Date(),
                encryptedRefreshToken: "x",
                scopes: [],
            },
        });
        const domain = (name: string, managed: boolean) =>
            dataAccess.client.domain.create({
                data: {
                    organizationId: organization.id,
                    name,
                    status: "VERIFIED",
                    ...(managed
                        ? {
                              cloudflareZoneId: `zone-${name}`,
                              cloudflareZoneName: name,
                              cloudflareConnectionId: connection.id,
                          }
                        : {}),
                },
            });
        return { appId: created.id, connectionId: connection.id, domain };
    }

    it("groups proxied hostnames by zone, leaving out what Cloudflare's proxy does not cover", async () => {
        const { appId, connectionId, domain } = await app();
        const [shop, blog, plain] = [
            await domain("shop.test", true),
            await domain("blog.test", true),
            await domain("plain.test", false),
        ];
        const hostname = (name: string, domainId: string, cloudflareProxied: boolean, pathPrefix = "/") =>
            dataAccess.client.appDomain.create({
                data: { appId, hostname: name, pathPrefix, port: 80, domainId, cloudflareProxied },
            });
        await hostname("shop.test", shop.id, true);
        await hostname("www.shop.test", shop.id, true);
        // Two paths on one hostname purge it once.
        await hostname("www.shop.test", shop.id, true, "/api");
        // A hostname two levels down is served straight from the Servers.
        await hostname("eu.api.shop.test", shop.id, true);
        await hostname("admin.shop.test", shop.id, false);
        await hostname("blog.test", blog.id, true);
        await hostname("plain.test", plain.id, true);

        await expect(proxiedZonesOf(appId)).resolves.toEqual(
            expect.arrayContaining([
                { connectionId, zoneId: "zone-shop.test", hostnames: ["shop.test", "www.shop.test"] },
                { connectionId, zoneId: "zone-blog.test", hostnames: ["blog.test"] },
            ]),
        );
        expect(await proxiedZonesOf(appId)).toHaveLength(2);
        await expect(proxiedZonesOf(crypto.randomUUID())).resolves.toEqual([]);
    });
});

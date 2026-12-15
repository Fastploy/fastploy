import type { domainContracts } from "@/shared/contracts/app/domains";
import type { Fixture, OrganizationIds } from "./matrix.utils";

export function domainsFixtures(ids: OrganizationIds) {
    const domain = { params: { domainId: ids.domainId } };
    const route = { params: { appId: ids.appId, appDomainId: ids.appDomainId } };
    const hostname = { hostname: "shop.example.org", pathPrefix: "/", port: 80 };
    return {
        listDomains: {},
        checkDomains: {},
        addDomain: { body: { name: "example.org" } },
        verifyDomain: domain,
        listCloudflareZones: {},
        addCloudflareZones: { body: { names: ["example.org"] } },
        setEverySubdomain: { ...domain, body: { computeId: null } },
        removeDomain: domain,
        getAppDomainOptions: { params: { appId: ids.appId } },
        getAppDomainSetup: route,
        saveAppDomain: { params: { appId: ids.appId }, body: hostname },
        generateAppDomain: { params: { appId: ids.appId } },
        deleteAppDomain: route,
        setAppDomainCloudflareProxied: { ...route, body: { proxied: false } },
        checkAppDomain: route,
        signInToRoute: { body: { appId: ids.appId, return: "https://web.example.com/" } },
    } satisfies Record<keyof typeof domainContracts, Fixture>;
}

import type { domainContracts } from "@/shared/contracts/app/domains";
import type { Fixture, OrganizationIds } from "./matrix.utils";

export function domainsFixtures(ids: OrganizationIds) {
    const domain = { params: { domainId: ids.domainId } };
    const route = { params: { appId: ids.appId, appDomainId: ids.appDomainId } };
    const hostname = { subdomain: "shop", domainId: null, pathPrefix: "/", port: 80 };
    return {
        listDomains: {},
        checkDomains: {},
        addDomain: { body: { name: "example.org", computeId: null } },
        verifyDomain: domain,
        setDomainCompute: { ...domain, body: { computeId: null } },
        removeDomain: domain,
        getAppDomainOptions: { params: { appId: ids.appId } },
        saveAppDomain: { params: { appId: ids.appId }, body: hostname },
        generateAppDomain: { params: { appId: ids.appId } },
        deleteAppDomain: route,
        setAppDomainCloudflareProxied: { ...route, body: { proxied: false } },
        checkAppDomain: route,
        signInToRoute: { body: { appId: ids.appId, return: "https://web.example.com/" } },
    } satisfies Record<keyof typeof domainContracts, Fixture>;
}

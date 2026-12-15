import { bind } from "@/api/bind";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import appDomainService from "@/server/domains/app-domain.service";
import {
    appDomainOptions,
    appDomainSetup,
    checkRequestedAppDomain,
    generateRequestedAppDomain,
    saveRequestedAppDomain,
} from "@/server/domains/app-domain-requests.utils";
import domainService from "@/server/domains/domain.service";
import {
    addCloudflareZones,
    checkedRow,
    cloudflareZoneRows,
    domainsPage,
    everySubdomainMessage,
    syncDomainAppDomains,
} from "@/server/domains/domain-rows.utils";
import routeAccessService from "@/server/domains/route-access.service";
import { domainContracts as contracts } from "@/shared/contracts/app/domains";
import { appDomainStatusZodModel } from "@/shared/model/app-domain.model";
import { domainStatusZodModel } from "@/shared/model/domain.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

export const domainRoutes = [
    bind(contracts.listDomains, ({ identity }) => domainsPage(identity.session.organizationId)),
    bind(contracts.checkDomains, async ({ identity }) => {
        const domains = await domainService.list(identity.session.organizationId);
        return Promise.all(domains.map(checkedRow));
    }),
    bind(contracts.addDomain, async ({ identity, body: { name } }) => {
        const domain = await domainService.add(identity.session.organizationId, name);
        return { domainId: domain.id, managed: Boolean(domain.cloudflareZoneId) };
    }),
    bind(contracts.verifyDomain, async ({ identity, params: { domainId } }) => {
        const domain = await domainService.verify(identity.session.organizationId, domainId);
        // Routes pick up both the verification and a newly added wildcard record.
        if (domain.status === "VERIFIED") await syncDomainAppDomains(domain.id);
        return {
            status: domainStatusZodModel.parse(domain.status),
            name: domain.name,
            statusMessage: domain.statusMessage,
        };
    }),
    bind(contracts.listCloudflareZones, ({ identity }) => cloudflareZoneRows(identity.session.organizationId)),
    bind(contracts.addCloudflareZones, ({ identity, body: { names } }) =>
        addCloudflareZones(identity.session.organizationId, names),
    ),
    bind(contracts.setEverySubdomain, async ({ identity, params: { domainId }, body: { computeId } }) => {
        const domain = await domainService.serveEverySubdomain(identity.session.organizationId, domainId, computeId);
        await syncDomainAppDomains(domainId);
        return { message: everySubdomainMessage(domain) };
    }),
    bind(contracts.removeDomain, async ({ identity, params: { domainId } }) => {
        await domainService.remove(identity.session.organizationId, domainId);
        return undefined;
    }),
    bind(contracts.getAppDomainOptions, ({ identity, params: { appId } }) =>
        appDomainOptions(identity.session.organizationId, appId),
    ),
    bind(contracts.getAppDomainSetup, ({ identity, params: { appDomainId } }) =>
        appDomainSetup(identity.session.organizationId, appDomainId, UserGroupUtils.isAdmin(identity.session)),
    ),
    bind(contracts.saveAppDomain, async ({ identity, params: { appId }, body }) => {
        // Adding a Domain is for those who manage the Organization's Domains, as on the Domains page.
        const mayAddDomain = UserGroupUtils.isAdmin(identity.session);
        const saved = await saveRequestedAppDomain(identity.session.organizationId, { ...body, appId, mayAddDomain });
        return { appDomainId: saved.appDomainId, status: appDomainStatusZodModel.parse(saved.status) };
    }),
    bind(contracts.generateAppDomain, async ({ identity, params: { appId } }) => {
        const generated = await generateRequestedAppDomain(identity.session.organizationId, appId);
        return { appDomainId: generated.appDomainId, status: appDomainStatusZodModel.parse(generated.status) };
    }),
    bind(contracts.deleteAppDomain, async ({ params: { appId, appDomainId } }) => {
        await appDeploymentService.withMutableApp(appId, () => appDomainService.remove(appDomainId));
        return undefined;
    }),
    bind(contracts.setAppDomainCloudflareProxied, async ({ params: { appId, appDomainId }, body: { proxied } }) => {
        await appDeploymentService.withMutableApp(appId, () =>
            appDomainService.setCloudflareProxied(appDomainId, proxied),
        );
        return undefined;
    }),
    bind(contracts.checkAppDomain, async ({ identity, params: { appDomainId } }) => {
        const checked = await checkRequestedAppDomain(identity.session.organizationId, appDomainId);
        return { status: appDomainStatusZodModel.parse(checked.status), message: checked.message };
    }),
    bind(contracts.signInToRoute, async ({ identity, body }) => ({
        redirect: await routeAccessService.signIn(identity.session, body.appId, body.return),
    })),
];

import { domainStatusZodModel } from "@/shared/model/domain.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { DomainDnsUnavailableError } from "../adapters/domain-dns.adapter";
import appDeploymentService from "../deployments/app-deployment.service";
import appDomainService from "./app-domain.service";
import domainService from "./domain.service";
import generatedDomainService from "./generated-domain.service";

async function appComputeId(appId: string) {
    const app = await dataAccess.client.app.findUniqueOrThrow({
        where: { id: appId },
        select: { name: true, environment: { select: { computeId: true } } },
    });
    return { name: app.name, computeId: app.environment.computeId };
}

export async function appDomainOptions(organizationId: string, appId: string) {
    const app = await appComputeId(appId);
    // A domain sends its hostnames to one Compute; one without a Compute takes this App's on its first App domain.
    const domains = await dataAccess.client.domain.findMany({
        where: { organizationId, OR: [{ computeId: app.computeId }, { computeId: null }] },
        orderBy: { name: "asc" },
        select: { id: true, name: true, status: true },
    });
    return {
        builtInDomain: await generatedDomainService.computeDomain(app.computeId),
        suggestedSubdomain: await appDomainService.availableGeneratedLabel(app.computeId, app.name),
        appSubdomain: generatedDomainService.suggestLabel(app.name),
        domains: domains.map((domain) => ({ ...domain, status: domainStatusZodModel.parse(domain.status) })),
    };
}

async function pickedHostname(organizationId: string, appId: string, subdomain: string, domainId: string | null) {
    if (!domainId) {
        if (!subdomain) throw new ServiceException("Enter a name for the generated domain.");
        return `${subdomain}.${await generatedDomainService.computeDomain((await appComputeId(appId)).computeId)}`;
    }
    const domain = await dataAccess.client.domain.findFirst({ where: { id: domainId, organizationId } });
    if (!domain) throw new ServiceException("Domain not found.");
    return subdomain ? `${subdomain}.${domain.name}` : domain.name;
}

/** Keeps its status when public DNS cannot be reached right now. */
async function syncQuietly(appDomainId: string) {
    try {
        return await appDomainService.sync(appDomainId);
    } catch (error) {
        if (error instanceof DomainDnsUnavailableError) return undefined;
        throw error;
    }
}

type AppDomainRequest = {
    appId: string;
    id?: string | null;
    subdomain: string;
    domainId: string | null;
    pathPrefix: string;
    port: number;
};

export async function saveRequestedAppDomain(organizationId: string, request: AppDomainRequest) {
    const { appId, id, subdomain, domainId, pathPrefix, port } = request;
    if (id && !(await dataAccess.client.appDomain.findFirst({ where: { id, appId }, select: { id: true } })))
        throw new ServiceException("Domain not found.");
    const hostname = await pickedHostname(organizationId, appId, subdomain, domainId);
    const appDomain = await appDeploymentService.withMutableApp(appId, () =>
        appDomainService.save(organizationId, { appId, id: id ?? undefined, hostname, pathPrefix, port }),
    );
    return { appDomainId: appDomain.id, status: (await syncQuietly(appDomain.id))?.status ?? appDomain.status };
}

export async function generateRequestedAppDomain(organizationId: string, appId: string) {
    const appDomain = await appDeploymentService.withMutableApp(appId, () =>
        appDomainService.generateDomain(organizationId, appId),
    );
    return { appDomainId: appDomain.id, status: (await syncQuietly(appDomain.id))?.status ?? appDomain.status };
}

/** Its domain's certificate record first while the domain is not verified yet. */
export async function checkRequestedAppDomain(organizationId: string, appDomainId: string) {
    const { domainId, domain, hostname } = await dataAccess.client.appDomain.findUniqueOrThrow({
        where: { id: appDomainId },
        select: { hostname: true, domainId: true, domain: { select: { status: true } } },
    });
    if (domainId && domain?.status !== "VERIFIED")
        await domainService.verify(organizationId, domainId).catch((error) => {
            if (!(error instanceof DomainDnsUnavailableError)) throw error;
        });
    const appDomain = await syncQuietly(appDomainId);
    if (!appDomain) throw new ServiceException("Public DNS could not be checked. Try again shortly.");
    return { status: appDomain.status, message: appDomain.statusMessage ?? `${hostname} is live` };
}

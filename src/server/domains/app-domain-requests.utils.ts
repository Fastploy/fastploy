import { appDomainStatusZodModel } from "@/shared/model/app-domain.model";
import { domainStatusZodModel } from "@/shared/model/domain.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import domainDns, { DomainDnsUnavailableError } from "../adapters/domain-dns.adapter";
import cloudflareConnectionService from "../connections/cloudflare-connection.service";
import appDeploymentService from "../deployments/app-deployment.service";
import appDomainService from "./app-domain.service";
import domainService from "./domain.service";
import generatedDomainService from "./generated-domain.service";

/** Every domain of the Organization: a hostname goes to its App's Compute whichever domain it is below. */
export async function appDomainOptions(organizationId: string, appId: string) {
    const app = await dataAccess.client.app.findUniqueOrThrow({ where: { id: appId }, select: { name: true } });
    const domains = await dataAccess.client.domain.findMany({
        where: { organizationId },
        orderBy: { name: "asc" },
        select: { id: true, name: true, status: true },
    });
    return {
        appSubdomain: generatedDomainService.suggestLabel(app.name),
        domains: domains.map((domain) => ({ ...domain, status: domainStatusZodModel.parse(domain.status) })),
    };
}

/** So a hostname on a domain nobody added yet is added in the same step. */
async function addDomainFor(organizationId: string, hostname: string, mayAddDomain: boolean) {
    if (generatedDomainService.isGenerated(hostname) || (await domainService.findCovering(organizationId, hostname)))
        return;
    if (!mayAddDomain) throw new ServiceException(`Ask an admin to add the domain of ${hostname} on the Domains page.`);
    await domainService.addFor(organizationId, hostname);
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
    hostname: string;
    pathPrefix: string;
    port: number;
    /** Whoever asks may add the domain a new hostname is below when the Organization has not added it yet. */
    mayAddDomain: boolean;
};

export async function saveRequestedAppDomain(organizationId: string, request: AppDomainRequest) {
    const { appId, id, hostname, pathPrefix, port } = request;
    if (id && !(await dataAccess.client.appDomain.findFirst({ where: { id, appId }, select: { id: true } })))
        throw new ServiceException("Domain not found.");
    if (!id) await addDomainFor(organizationId, hostname, request.mayAddDomain);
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

/**
 * What one App domain still needs, for its Add custom domain dialog. `MANAGED`: Fastploy writes the records in
 * Cloudflare. `CLOUDFLARE`: the domain's nameservers are Cloudflare's, so connecting the account that holds it writes
 * them. `OTHER`: the records to add by hand. `GENERATED`: Fastploy runs its DNS.
 */
export async function appDomainSetup(organizationId: string, appDomainId: string) {
    const { hostname, status, statusMessage, domain } = await dataAccess.client.appDomain.findUniqueOrThrow({
        where: { id: appDomainId },
        select: { hostname: true, status: true, statusMessage: true, domain: true },
    });
    const base = {
        hostname,
        domainName: domain?.name ?? null,
        status: appDomainStatusZodModel.parse(status),
        statusMessage,
        records: [],
        offerCloudflare: null,
    };
    if (!domain) return { ...base, provider: "GENERATED" as const };
    if (domain.cloudflareZoneId) return { ...base, provider: "MANAGED" as const };
    const [records, onCloudflare] = await Promise.all([
        domainService.recordsFor(organizationId, domain.id, hostname).catch((error) => {
            if (error instanceof DomainDnsUnavailableError) return [];
            throw error;
        }),
        domainDns.onCloudflare(domain.name),
    ]);
    return {
        ...base,
        records,
        provider: onCloudflare ? ("CLOUDFLARE" as const) : ("OTHER" as const),
        offerCloudflare: onCloudflare ? await cloudflareConnectionService.offer(organizationId) : null,
    };
}

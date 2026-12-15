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

/** So a hostname on a domain nobody added yet is added in the same step. Returns the domain it added. */
async function addDomainFor(organizationId: string, hostname: string, mayAddDomain: boolean) {
    if (generatedDomainService.isGenerated(hostname) || (await domainService.findCovering(organizationId, hostname)))
        return undefined;
    if (!mayAddDomain) throw new ServiceException(`Ask an admin to add the domain of ${hostname} on the Domains page.`);
    return domainService.addFor(organizationId, hostname);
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
    const added = id ? undefined : await addDomainFor(organizationId, hostname, request.mayAddDomain);
    const appDomain = await appDeploymentService
        .withMutableApp(appId, () =>
            appDomainService.save(organizationId, { appId, id: id ?? undefined, hostname, pathPrefix, port }),
        )
        .catch(async (error) => {
            // A domain added for this hostname alone goes again, with the records it wrote, when the hostname is refused.
            if (added)
                await domainService
                    .remove(organizationId, added.id)
                    .catch((cleanup) =>
                        console.warn("[Domains] Domain added for a refused hostname kept", added.id, cleanup),
                    );
            throw error;
        });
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
 * them, which only an admin may do. `OTHER`: the records to add by hand. `GENERATED`: Fastploy runs its DNS.
 */
export async function appDomainSetup(organizationId: string, appDomainId: string, mayConnect: boolean) {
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
        askAdminForCloudflare: false,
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
    // Connecting Cloudflare is for admins; anyone else is told to ask one.
    const offer = onCloudflare ? await cloudflareConnectionService.offer(organizationId) : null;
    return {
        ...base,
        records,
        provider: onCloudflare ? ("CLOUDFLARE" as const) : ("OTHER" as const),
        offerCloudflare: mayConnect ? offer : null,
        askAdminForCloudflare: !mayConnect && offer !== null,
    };
}

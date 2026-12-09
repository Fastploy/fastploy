import type { AppDomainRow, BuiltInDomainRow, DomainRow } from "@/shared/contracts/app/domains";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { DomainDnsUnavailableError } from "../adapters/domain-dns.adapter";
import cloudflareConnectionService from "../connections/cloudflare-connection.service";
import appDomainService from "./app-domain.service";
import cloudflareDomainService from "./cloudflare-domain.service";
import domainService from "./domain.service";
import generatedDomainService from "./generated-domain.service";

type ListedDomain = Awaited<ReturnType<typeof domainService.list>>[number];

/** `refusedOnRead` adds a Cloudflare refusal the SSL read just found. */
function uncheckedRow(domain: ListedDomain, refusedOnRead = false): DomainRow {
    return {
        id: domain.id,
        name: domain.name,
        status: domain.status,
        statusMessage: domain.statusMessage,
        computeId: domain.computeId,
        records: [],
        dnsError: null,
        checking: true,
        cloudflare: domain.cloudflareZoneId
            ? {
                  proxied: domain.appDomains.some((appDomain) => appDomain.cloudflareProxied),
                  sslMode: null,
                  retrying: domain.cloudflareRetrying,
                  refused: Boolean(domain.cloudflareConnection?.lastError) || refusedOnRead,
              }
            : null,
        appDomains: domain.appDomains.map(toAppDomainRow),
    };
}

export async function checkedRow(domain: ListedDomain): Promise<DomainRow> {
    const [dns, ssl] = await Promise.all([readRecords(domain), cloudflareDomainService.sslReading(domain)]);
    const row = uncheckedRow(domain, ssl.refused);
    return {
        ...row,
        ...dns,
        checking: false,
        cloudflare: row.cloudflare && { ...row.cloudflare, sslMode: ssl.mode ?? null },
    };
}

/** One domain's DNS must not take the page down. */
async function readRecords(domain: ListedDomain) {
    try {
        return { records: await domainService.dnsRecords(domain), dnsError: null };
    } catch (error) {
        if (!(error instanceof ServiceException)) console.warn("[Domains] DNS records not read", error);
        return {
            records: [],
            dnsError:
                error instanceof ServiceException
                    ? error.message
                    : "Fastploy could not read this domain's DNS just now. Reload the page to check again.",
        };
    }
}

function toAppDomainRow({
    id,
    hostname,
    pathPrefix,
    status,
    statusMessage,
    app,
}: {
    id: string;
    hostname: string;
    pathPrefix: string;
    status: string;
    statusMessage: string | null;
    app: { id: string; name: string; projectId: string; environmentId: string };
}): AppDomainRow {
    return {
        id,
        address: `${hostname}${pathPrefix === "/" ? "" : pathPrefix}`,
        status,
        statusMessage,
        app: { id: app.id, name: app.name, projectId: app.projectId, environmentId: app.environmentId },
    };
}

const appDomainRowSelect = { id: true, hostname: true, pathPrefix: true, status: true, statusMessage: true } as const;

/** Without the slow DNS reads. */
export async function domainsPage(organizationId: string) {
    const [domains, computes, generatedDomains, cloudflareConnected] = await Promise.all([
        domainService.list(organizationId),
        dataAccess.client.compute.findMany({
            where: { organizationId, status: { not: "DECOMMISSIONING" } },
            orderBy: { name: "asc" },
            select: { id: true, name: true, addressLabel: true },
        }),
        // Hostnames without a domain are built in: below their Compute's own domain.
        dataAccess.client.appDomain.findMany({
            where: { domainId: null, app: { project: { organizationId } } },
            orderBy: [{ hostname: "asc" }, { pathPrefix: "asc" }],
            select: {
                ...appDomainRowSelect,
                app: {
                    select: {
                        id: true,
                        name: true,
                        projectId: true,
                        environmentId: true,
                        environment: { select: { computeId: true } },
                    },
                },
            },
        }),
        cloudflareConnectionService.isConnected(organizationId),
    ]);
    return {
        domains: domains.map((domain) => uncheckedRow(domain)),
        builtIn: builtInDomains(computes, generatedDomains),
        computes: computes.map(({ id, name }) => ({ id, name })),
        offerCloudflare: cloudflareOffer(cloudflareConnected),
    };
}

function cloudflareOffer(connected: boolean) {
    if (!cloudflareConnectionService.isAvailable()) return null;
    return connected ? ("add" as const) : ("connect" as const);
}

/** A Compute gets its label on first use, so one without a label has no generated domains yet and is left out. */
function builtInDomains(
    computes: { id: string; addressLabel: string | null }[],
    domains: (Parameters<typeof toAppDomainRow>[0] & { app: { environment: { computeId: string } } })[],
): BuiltInDomainRow[] {
    return computes.flatMap(({ id, addressLabel }) =>
        addressLabel
            ? [
                  {
                      computeId: id,
                      name: `${addressLabel}.${generatedDomainService.platformDomain()}`,
                      appDomains: domains.filter(({ app }) => app.environment.computeId === id).map(toAppDomainRow),
                  },
              ]
            : [],
    );
}

/** So they move on without waiting. */
export async function syncDomainAppDomains(domainId: string) {
    const domains = await dataAccess.client.appDomain.findMany({ where: { domainId }, select: { id: true } });
    await mapConcurrent(domains, 4, (appDomain) =>
        appDomainService.sync(appDomain.id).catch((error) => {
            if (!(error instanceof DomainDnsUnavailableError)) throw error;
        }),
    );
}

/** What is left to do after a domain moved: nothing in a zone Fastploy manages, one record elsewhere. */
export function computeChangedMessage(domain: {
    name: string;
    computeId: string | null;
    cloudflareZoneId: string | null;
}) {
    if (!domain.computeId) return "Domains now point to no Compute";
    if (domain.cloudflareZoneId) return "Domains now point to the new Compute";
    return `Domains now point to the new Compute. Change *.${domain.name} to ${generatedDomainService.computeTarget(domain.computeId)} at your DNS provider`;
}

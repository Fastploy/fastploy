import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";

/** The Domain through which another Organization reserved a hostname. */
type Holder = { domain: { name: string } | null };

type HostnameUse = {
    organizationId: string;
    environmentId: string;
    appDomainId?: string;
    hostname: string;
    pathPrefix: string;
    domainId: string | null;
};

/** One at a time per hostname, so two Organizations never both find it free. */
async function lockHostname(tx: Prisma.TransactionClient, hostname: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`app-domain/${hostname}`}, 0))`;
}

/** Held until the transaction ends, so the Domain is neither verified nor loses it meanwhile. */
async function isVerified(tx: Prisma.TransactionClient, domainId: string) {
    const [domain] = await tx.$queryRaw<{ status: string }[]>`
        SELECT "status" FROM "Domain" WHERE "id" = ${domainId} FOR SHARE`;
    return domain?.status === "VERIFIED";
}

export function holderElsewhere(
    client: Prisma.TransactionClient,
    hostname: string,
    organizationId: string,
): Promise<Holder | null> {
    return client.appDomain.findFirst({
        where: { hostname, unverifiedIn: "", app: { project: { organizationId: { not: organizationId } } } },
        select: { domain: { select: { name: true } } },
    });
}

export function heldMessage(hostname: string, { domain }: Holder) {
    if (!domain) return `${hostname} is already in use.`;
    return `Another Organization uses ${hostname} through ${domain.name}, which it verified. If ${domain.name} is yours now, verify it on the Domains page.`;
}

/**
 * What `AppDomain.unverifiedIn` gets when the hostname is saved: only a verified Domain reserves it across
 * Organizations. Refused when another Organization reserved it, and when this one has it at the same path or in another
 * Environment, so that it has one certificate.
 */
export async function claimOnSave(tx: Prisma.TransactionClient, use: HostnameUse): Promise<string> {
    await lockHostname(tx, use.hostname);
    const unverifiedIn = use.domainId && !(await isVerified(tx, use.domainId)) ? use.organizationId : "";
    const holder = await holderElsewhere(tx, use.hostname, use.organizationId);
    if (holder) throw new ServiceException(heldMessage(use.hostname, holder));
    const own = await tx.appDomain.findMany({
        where: {
            hostname: use.hostname,
            app: { project: { organizationId: use.organizationId } },
            ...(use.appDomainId && { id: { not: use.appDomainId } }),
        },
        select: { pathPrefix: true, app: { select: { environmentId: true } } },
    });
    if (own.some(({ app }) => app.environmentId !== use.environmentId))
        throw new ServiceException(`${use.hostname} is already in use by an App in another Environment.`);
    if (own.some(({ pathPrefix }) => pathPrefix === use.pathPrefix))
        throw new ServiceException(`${use.hostname}${use.pathPrefix === "/" ? "" : use.pathPrefix} is already in use.`);
    return unverifiedIn;
}

/** Reserves an App domain's hostname once its Domain is verified; answers who holds it when another got there first. */
export async function claimVerified(
    appDomain: { id: string; hostname: string; domainId: string },
    organizationId: string,
): Promise<Holder | null> {
    return dataAccess.client.$transaction(async (tx) => {
        await lockHostname(tx, appDomain.hostname);
        if (!(await isVerified(tx, appDomain.domainId))) return null;
        const holder = await holderElsewhere(tx, appDomain.hostname, organizationId);
        if (!holder) await tx.appDomain.update({ where: { id: appDomain.id }, data: { unverifiedIn: "" } });
        return holder;
    });
}

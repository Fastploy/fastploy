import { type Domain, Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { coveredByDomainCertificate } from "./certificate-name.utils";

/** Most specific first, down to but not including the top-level label. */
export function parentNames(hostname: string): string[] {
    const labels = hostname.split(".");
    return labels.slice(0, -1).map((_, index) => labels.slice(index).join("."));
}

export const heldElsewhereMessage = (name: string) =>
    `Another Organization verified ${name}. If it is yours now, remove that Organization's _acme-challenge record and add the one shown here.`;

/** Only one Organization can hold a name verified; another keeps it pending and hears why. */
export async function markVerified(domain: Domain): Promise<Domain> {
    try {
        return await dataAccess.client.domain.update({
            where: { id: domain.id },
            data: { status: "VERIFIED", verifiedAt: new Date(), lastCheckedAt: new Date(), statusMessage: null },
        });
    } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
        return dataAccess.client.domain.update({
            where: { id: domain.id },
            data: {
                lastCheckedAt: new Date(),
                statusMessage: heldElsewhereMessage(domain.name),
            },
        });
    }
}

/** Addresses outside Production carry their Environment, so shop-staging and shop never look alike. */
export function environmentLabel(environment: { type: string; slug: string }): string[] {
    return environment.type === "PRODUCTION" ? [] : [environment.slug];
}

/** The platform domain or a name below it: Fastploy generates those. */
export function withinPlatformDomain(name: string, platformDomain: string): boolean {
    return name === platformDomain || name.endsWith(`.${platformDomain}`);
}

/**
 * Also a zone that holds the platform domain: Fastploy writes records there itself, so Add from Cloudflare leaves it
 * out. A person may still add it by name, as they may any parent of the platform domain.
 */
export function overlapsPlatformDomain(name: string, platformDomain: string): boolean {
    return withinPlatformDomain(name, platformDomain) || platformDomain.endsWith(`.${name}`);
}

/** One label below the domain on the Compute the domain's wildcard points at, so it needs no record of its own. */
export function servedByWildcard(
    domain: { name: string; computeId: string | null },
    hostname: string,
    computeId: string,
) {
    return (
        computeId === domain.computeId && hostname !== domain.name && coveredByDomainCertificate(hostname, domain.name)
    );
}

type HostnameOnCompute = { hostname: string; app: { environment: { computeId: string } } };

/** Each hostname once, with the Compute of the App that serves it: one hostname stays in one Environment. */
export function hostnameComputes(appDomains: HostnameOnCompute[]): Map<string, string> {
    return new Map(appDomains.map(({ hostname, app }) => [hostname, app.environment.computeId]));
}

import { type Domain, Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";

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

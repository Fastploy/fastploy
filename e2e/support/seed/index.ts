import { PrismaPg } from "@prisma/adapter-pg";
import { type Prisma, PrismaClient } from "@prisma/client";
import { addMember, createOrganization, createUser, USERS } from "./accounts";
import { createCompute } from "./compute";
import { createDomains } from "./domains";
import { createProject, createProjectWithApp, type SeededApp } from "./projects";
import { createNotificationWebhook } from "./settings";

/**
 * The seed's "now": every date the dashboard shows is a fixed distance before it, so a page whose clock is frozen
 * here (the visual tests, `page.clock`) reads the same dates and relative times on every run. Each area's records
 * live in their own file in this folder, and this file only calls them.
 */
export const SEEDED_AT = new Date("2026-11-24T10:00:00Z");
const DAY_MS = 86_400_000;
const daysBefore = (days: number) => new Date(SEEDED_AT.getTime() - days * DAY_MS);

export type SeedData = {
    acme: SeededApp & {
        id: string;
        name: string;
        domainName: string;
        /** A Domain in a zone of a Cloudflare connection that Cloudflare refuses. */
        refusedDomainName: string;
        webhookName: string;
        /** A Project of its own for the test that stages and discards a change. */
        staging: SeededApp;
    };
    globex: { id: string; name: string; projectName: string };
    /** The seed's "now": its Deployments started whole hours before it, so a clock frozen here reads them exactly. */
    seededAt: string;
};

export function prismaClient(databaseUrl: string) {
    return new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
}

async function seedAcme(db: Prisma.TransactionClient, ownerId: string, adminId: string, memberId: string) {
    const name = "Acme";
    const createdAt = daysBefore(30);
    const id = await createOrganization(db, name, ownerId, createdAt);
    await addMember(db, id, adminId, "admin", daysBefore(20));
    await addMember(db, id, memberId, "member", daysBefore(10));
    const compute = await createCompute(db, id, createdAt);
    const storefront = await createProjectWithApp(db, id, compute.id, {
        projectName: "Storefront",
        appName: "web",
        createdAt: daysBefore(7),
    });
    const staging = await createProjectWithApp(db, id, compute.id, {
        projectName: "Checkout",
        appName: "api",
        createdAt: daysBefore(6),
    });
    const domains = await createDomains(db, { organizationId: id, computeId: compute.id, ownerId, createdAt });
    const webhook = await createNotificationWebhook(db, id, createdAt);
    return { id, name, ...storefront, ...domains, ...webhook, staging };
}

/** A second Organization of the Acme owner, for the Organization switcher. */
async function seedGlobex(db: Prisma.TransactionClient, ownerId: string) {
    const name = "Globex";
    const createdAt = daysBefore(15);
    const id = await createOrganization(db, name, ownerId, createdAt);
    const compute = await createCompute(db, id, createdAt);
    const { projectName } = await createProject(db, id, compute.id, "Billing", createdAt);
    return { id, name, projectName };
}

/** The data every test can rely on. Tests that change data make their own Organization or Project instead. */
export async function seed(databaseUrl: string): Promise<SeedData> {
    const db = prismaClient(databaseUrl);
    try {
        const seeded = await db.$transaction(
            async (transaction) => {
                const ownerId = await createUser(transaction, USERS.owner, {
                    name: "Olivia Owner",
                    createdAt: daysBefore(30),
                });
                const adminId = await createUser(transaction, USERS.admin, {
                    name: "Adam Admin",
                    createdAt: daysBefore(20),
                });
                const memberId = await createUser(transaction, USERS.member, {
                    name: "Mia Member",
                    createdAt: daysBefore(10),
                });
                const operatorId = await createUser(transaction, USERS.operator, {
                    name: "Otto Operator",
                    role: "platform_operator",
                    createdAt: daysBefore(60),
                });
                await createOrganization(transaction, "Fastploy Operations", operatorId, daysBefore(60));
                const acme = await seedAcme(transaction, ownerId, adminId, memberId);
                const globex = await seedGlobex(transaction, ownerId);
                return { acme, globex, seededAt: SEEDED_AT.toISOString() };
            },
            { timeout: 30_000 },
        );
        // The app's own services reserve the Deployments; their database client reads DATABASE_URL on import.
        process.env.DATABASE_URL = databaseUrl;
        const { createDeployments } = await import("./deployments");
        await createDeployments(SEEDED_AT, USERS.owner, [
            { appId: seeded.acme.appId, statuses: ["SUPERSEDED", "ERROR", "CANCELLED", "APPLIED"] },
            { appId: seeded.acme.staging.appId, statuses: ["APPLIED"] },
        ]);
        return seeded;
    } finally {
        await db.$disconnect();
    }
}

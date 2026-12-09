import type { Prisma } from "@prisma/client";

/** A Compute with no Agent: nothing watches it and no request reaches a cluster. */
export function createCompute(db: Prisma.TransactionClient, organizationId: string, createdAt: Date) {
    return db.compute.create({ data: { organizationId, name: "Primary", status: "READY", createdAt } });
}

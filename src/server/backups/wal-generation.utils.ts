import type { Prisma } from "@prisma/client";

/**
 * In the transaction that swaps its data, so its stream uploads to a new folder from a Replica on the new data, and its
 * next Backup is full.
 */
export async function startWalGeneration(tx: Prisma.TransactionClient, appId: string, at: Date) {
    await tx.backupPolicy.updateMany({
        where: { appId, kind: "POSTGRES_PHYSICAL", app: { appType: "POSTGRES" } },
        data: { walGeneration: { increment: 1 }, walGenerationAt: at },
    });
}

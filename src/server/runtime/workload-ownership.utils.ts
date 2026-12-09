import type { Prisma } from "@prisma/client";

type Transaction = Prisma.TransactionClient;

export const postgresWorkload = (appId: string) => `postgres:${appId}`;

export const volumeWorkload = (handle: string) => `volume:${handle}`;

async function highestEpoch(tx: Transaction, workload: string): Promise<number> {
    const [row] = await tx.$queryRaw<{ epoch: number | null }[]>`
        SELECT GREATEST(
            (SELECT max("epoch") FROM "workload_ownership" WHERE "workload" = ${workload}),
            (SELECT max((entry->>'epoch')::int) FROM "server_lease", jsonb_array_elements("epochs") AS entry
                WHERE entry->>'workload' = ${workload})
        ) AS "epoch"`;
    return row?.epoch ?? 0;
}

/** Above any epoch the rows or the Agents have seen; `movedFrom`'s peers then answer it "moved". */
export async function assignOwnership(
    tx: Transaction,
    workload: string,
    serverId: string,
    movedFrom: string | null,
    since: Date,
) {
    const epoch = (await highestEpoch(tx, workload)) + 1;
    await tx.workloadOwnership.upsert({
        where: { workload },
        create: { workload, serverId, epoch, since, movedFrom },
        update: { serverId, epoch, since, movedFrom, movingTo: null },
    });
}

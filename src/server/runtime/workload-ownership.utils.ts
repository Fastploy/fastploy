import type { Prisma } from "@prisma/client";

type Transaction = Prisma.TransactionClient;

export const postgresWorkload = (appId: string) => `postgres:${appId}`;

export const volumeWorkload = (handle: string) => `volume:${handle}`;

/**
 * An Agent's epoch or generation above it is ignored. Each is an `integer` column the control plane raises by one a
 * move, so however high an Agent reports one, a billion moves are left.
 */
export const HIGHEST_REPORTED = 2 ** 30;

async function highestEpoch(tx: Transaction, workload: string): Promise<number> {
    const [row] = await tx.$queryRaw<{ epoch: number | null }[]>`
        SELECT GREATEST(
            (SELECT max("epoch") FROM "workload_ownership" WHERE "workload" = ${workload}),
            (SELECT max("epoch") FROM "ReturnedVolume" WHERE ${volumeWorkload("")} || "handle" = ${workload}),
            (SELECT max(LEAST((entry->>'epoch')::numeric, ${HIGHEST_REPORTED})::int)
                FROM "server_lease", jsonb_array_elements("epochs") AS entry WHERE entry->>'workload' = ${workload})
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

/**
 * Takes the Volume from the Server it was given back to, if it was. Answers the epoch that Server's peers say it moved
 * at, above any it has seen.
 */
export async function withdrawVolume(tx: Transaction, handle: string): Promise<number> {
    const workload = volumeWorkload(handle);
    const epoch = (await highestEpoch(tx, workload)) + 1;
    await tx.workloadOwnership.deleteMany({ where: { workload } });
    return epoch;
}

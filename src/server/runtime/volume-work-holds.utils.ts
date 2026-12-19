import dataAccess from "../adapters/db.client";

/** Work on a Volume that stops the Apps using it and starts them again once it ended. */
export type HoldingWork = "UPGRADING" | "RESTORING" | "MOVING";

/**
 * The Apps a PostgreSQL upgrade, a Volume restore or a Volume move holds stopped (`postgres-upgrade.service.ts`,
 * `volume-restore.service.ts`, `volume-move.service.ts`): none of their Replicas runs on purpose until it ends.
 */
export async function volumeWorkHolds(appIds: string[]): Promise<Map<string, HoldingWork>> {
    if (appIds.length === 0) return new Map();
    const [upgrades, restores, moves] = await Promise.all([
        dataAccess.client.postgresUpgrade.findMany({
            where: { activeAppId: { in: appIds } },
            select: { appId: true },
        }),
        dataAccess.client.restoreRun.findMany({
            where: { appIds: { hasSome: appIds }, appsStartedAt: null },
            select: { appIds: true },
        }),
        dataAccess.client.volumeMove.findMany({
            where: { appIds: { hasSome: appIds }, appsStartedAt: null },
            select: { appIds: true },
        }),
    ]);
    const holds = new Map<string, HoldingWork>();
    for (const { appIds: held } of moves) for (const appId of held) holds.set(appId, "MOVING");
    for (const { appIds: held } of restores) for (const appId of held) holds.set(appId, "RESTORING");
    for (const { appId } of upgrades) holds.set(appId, "UPGRADING");
    return holds;
}

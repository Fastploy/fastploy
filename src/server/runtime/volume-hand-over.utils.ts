import type { Prisma } from "@prisma/client";
import { SOURCE_KEPT_MS } from "./volume-move.utils";

export type HandedOver = {
    volumeId: string;
    sourceServerId: string;
    sourceHandle: string;
    targetServerId: string;
    targetHandle: string;
    sizeBytes: bigint;
};

/** Gives a Volume its image on another Server; the one it leaves is kept a day. */
export async function handOver(tx: Prisma.TransactionClient, volume: HandedOver, now: Date) {
    const { volumeId, sourceServerId, sourceHandle, targetServerId, targetHandle, sizeBytes } = volume;
    await tx.appVolume.update({
        where: { id: volumeId },
        data: {
            serverId: targetServerId,
            handle: targetHandle,
            movingSince: null,
            state: "READY",
            stateError: null,
        },
    });
    await tx.volumeDeletion.create({
        data: {
            handle: sourceHandle,
            serverId: sourceServerId,
            sizeBytes,
            notBefore: new Date(now.getTime() + SOURCE_KEPT_MS),
        },
    });
    // Snapshots stay on the source Server, so they no longer restore the Volume, nor Undo its upgrade.
    await tx.volumeSnapshot.updateMany({
        where: {
            volumeId,
            serverId: sourceServerId,
            kind: { in: ["RESTORE_POINT", "PRE_RESTORE", "PRE_UPGRADE"] },
        },
        data: { volumeId: null },
    });
}

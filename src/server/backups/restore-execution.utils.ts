import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { tryWithSessionLock, withSessionLock } from "../utils/pg-lock.utils";
import { restoreRunChanged } from "./backup-live.utils";

const restoreLock = (restoreId: string) => `fastploy:restore:${restoreId}`;

/** A session advisory lock on a connection of its own, released when the step ends or the connection breaks. */
export async function withRestoreLock<T>(
    restoreId: string,
    operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    return withSessionLock(restoreLock(restoreId), operation);
}

/** Answers that the Restore is busy rather than hold a connection and the request while it waits. */
export async function withFreeRestoreLock<T>(
    restoreId: string,
    operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const result = await tryWithSessionLock(restoreLock(restoreId), operation);
    if (!result.held) throw new ServiceException("This Restore is changing right now. Try again in a moment.");
    return result.value;
}

export async function failRestoreRun(
    restoreId: string,
    errorCode: string,
    errorMessage: string,
    left: { databaseEmptied?: true } = {},
): Promise<void> {
    await dataAccess.client.restoreRun.updateMany({
        where: { id: restoreId, status: { in: ["PREPARING", "RUNNING"] } },
        data: { activeTargetKey: null, errorCode, errorMessage, finishedAt: new Date(), status: "FAILED", ...left },
    });
    restoreRunChanged(restoreId);
}

/**
 * In the transaction that gives a database the data it had at `dataAt`. A restore that left the database empty after
 * that has nothing left to undo, and its Undo restore would replace this data without saving it first.
 */
export async function forgetEmptied(tx: Prisma.TransactionClient, targetAppId: string, dataAt: Date): Promise<void> {
    await tx.restoreRun.updateMany({
        where: { targetAppId, databaseEmptied: true, finishedAt: { gt: dataAt } },
        data: { databaseEmptied: false },
    });
}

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

/** A restore into a new database changes no other database, whatever became of the new one. */
const NEW_DATABASE_LEFT =
    "The database the Backup came from was not changed. The new database may hold part of the Backup: restore into it again, or delete it.";

/** What a restore that ends before it changed a database it replaces leaves. */
export function unchangedWords(intoNewDatabase: boolean): string {
    return intoNewDatabase ? NEW_DATABASE_LEFT : "Nothing was changed.";
}

/**
 * A restore stopped while it loaded the Backup. A database it replaced may be empty, and its Undo restore brings the
 * saved copy back; a new database holds part of the Backup at most, and no Backup is kept for its undo.
 */
export async function failLoadingRestoreRun(
    restore: { id: string; intoNewDatabase: boolean },
    errorCode: string,
    reason: string,
    undo?: string,
): Promise<void> {
    if (restore.intoNewDatabase) return failRestoreRun(restore.id, errorCode, `${reason} ${NEW_DATABASE_LEFT}`);
    return failRestoreRun(restore.id, errorCode, undo ? `${reason} ${undo}` : reason, { databaseEmptied: true });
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

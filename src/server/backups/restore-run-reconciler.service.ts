import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import taskService from "../runtime/task.service";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { restoreRunChanged } from "./backup-live.utils";
import { RUNNER_DEADLINE_GRACE_MS, RUNNER_TIMEOUT_SECONDS } from "./backup-task.utils";
import databaseRestoreRunService from "./database-restore-run.service";
import newDatabaseRestoreService from "./new-database-restore.service";
import { failRestoreRun, withRestoreLock } from "./restore-execution.utils";

const RECOVERY_CONCURRENCY = 4;
/** Its safety Backup or its task may have ended unseen. */
const QUIET_MS = 5 * 60_000;
const RESTORE_INCOMPLETE =
    "The restore stopped before it finished, so the data may be incomplete. Undo the restore to bring back the saved copy.";

/** A Volume's restore, and a Continuous PostgreSQL Backup's, are volume-restore.service.ts's. */
class RestoreRunReconcilerService {
    /** The worker's signal and its minute tick both reconcile. */
    private readonly turns = new KeyedQueue();

    async reconcileOpen(): Promise<void> {
        const restores = await dataAccess.client.restoreRun.findMany({
            where: {
                artifact: { kind: "DATABASE_LOGICAL" },
                status: { in: ["PREPARING", "RUNNING", "CANCELLING"] },
            },
            select: { id: true },
        });
        await mapConcurrent(restores, RECOVERY_CONCURRENCY, ({ id }) =>
            this.reconcile(id).catch((error) =>
                console.error("[RestoreRun] Reconciling a restore failed; it retries.", { restoreId: id, error }),
            ),
        );
    }

    reconcile(restoreId: string): Promise<void> {
        return this.turns.run(restoreId, () => this.reconcileNow(restoreId));
    }

    private async reconcileNow(restoreId: string): Promise<void> {
        const restore = await dataAccess.client.restoreRun.findUnique({
            where: { id: restoreId },
            select: {
                id: true,
                status: true,
                organizationId: true,
                updatedAt: true,
                taskId: true,
                intoNewDatabase: true,
            },
        });
        if (!restore) return;
        if (restore.status === "CANCELLING") {
            const { default: cancellation } = await import("./backup-operation-cancellation.service");
            await cancellation.cancelRestore(restore.organizationId, restore.id);
            return;
        }
        if (restore.status === "PREPARING") {
            if (restore.intoNewDatabase) return newDatabaseRestoreService.proceed(restore.id);
            if (restore.updatedAt.getTime() < Date.now() - QUIET_MS) await this.recoverPreparing(restore.id);
            return;
        }
        if (restore.status !== "RUNNING") return;
        if (!restore.taskId) return databaseRestoreRunService.proceed(restore.id);
        const task = await dataAccess.client.task.findUnique({ where: { id: restore.taskId } });
        if (!task) {
            if (restore.updatedAt.getTime() < Date.now() - QUIET_MS)
                await failRestoreRun(restore.id, "RESTORE_RUNNER_MISSING", RESTORE_INCOMPLETE, {
                    databaseEmptied: true,
                });
            return;
        }
        if (!task.finishedAt) {
            if (task.createdAt.getTime() < Date.now() - RUNNER_TIMEOUT_SECONDS * 1_000 - RUNNER_DEADLINE_GRACE_MS) {
                await failRestoreRun(restore.id, "RUNNER_DEADLINE_EXCEEDED", RESTORE_INCOMPLETE, {
                    databaseEmptied: true,
                });
                await taskService.cancel(task.id);
            }
            return;
        }
        await databaseRestoreRunService.recordEnd(restore.id, task);
        await databaseRestoreRunService.proceed(restore.id);
    }

    private async recoverPreparing(restoreId: string): Promise<void> {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { id: restoreId, status: "PREPARING" },
            include: { preRestoreBackupRun: true },
        });
        if (!restore) return;
        const safety = restore.preRestoreBackupRun;
        if (safety?.status === "COMPLETED" || safety?.status === "FAILED" || safety?.status === "CANCELLED") {
            const { default: databaseRestore } = await import("./database-restore.service");
            if (safety.status === "COMPLETED") await databaseRestore.continueAfterSafetyBackup(safety.id);
            else await databaseRestore.failAfterSafetyBackup(safety.id);
            return;
        }
        // The safety Backup's own reconciler closes it, stopped or not, and that closes or continues this restore.
        if (safety) return;
        await withRestoreLock(restore.id, async () => {
            const current = await dataAccess.client.restoreRun.findFirst({
                where: {
                    id: restore.id,
                    status: "PREPARING",
                    preRestoreBackupRunId: null,
                    updatedAt: { lt: new Date(Date.now() - QUIET_MS) },
                },
            });
            if (!current) return;
            await dataAccess.client.restoreRun.updateMany({
                where: { id: restore.id, status: "PREPARING", preRestoreBackupRunId: null },
                data: {
                    status: "FAILED",
                    activeTargetKey: null,
                    finishedAt: new Date(),
                    errorCode: "RESTORE_PREPARATION_INTERRUPTED",
                    errorMessage: "The restore stopped before it started. Nothing was changed. Start it again.",
                },
            });
            restoreRunChanged(restore.id);
        });
    }
}

const restoreRunReconcilerService = new RestoreRunReconcilerService();
export default restoreRunReconcilerService;

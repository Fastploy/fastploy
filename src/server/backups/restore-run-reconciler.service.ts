import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import taskService from "../runtime/task.service";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { restoreRunChanged } from "./backup-live.utils";
import {
    BACKUP_UNREADABLE,
    RUNNER_DEADLINE_GRACE_MS,
    RUNNER_TIMEOUT_SECONDS,
    runnerOutcome,
    unstartableRunnerReason,
} from "./backup-task.utils";
import { failRestoreRun, withRestoreLock } from "./restore-execution.utils";

const RECOVERY_CONCURRENCY = 4;
/** Its safety Backup or its task may have ended unseen. */
const QUIET_MS = 5 * 60_000;
const RESTORE_FAILED =
    "The restore failed on your Compute, so the data may be incomplete. Undo the restore to bring back the saved copy.";
/** A restore that fails with any other code fails with RESTORE_FAILED's words. */
const FAILURE_MESSAGES: Record<string, string> = {
    STORAGE_FAILED: `${BACKUP_UNREADABLE} Undo the restore to bring back the saved copy.`,
    DISK_FULL:
        "The database ran out of disk space during the restore, so its data may be incomplete. Undo the restore to bring back the saved copy, then make the database's Volume larger before you restore again.",
};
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
            select: { id: true, status: true, organizationId: true, updatedAt: true, taskId: true },
        });
        if (!restore) return;
        if (restore.status === "CANCELLING") {
            const { default: cancellation } = await import("./backup-operation-cancellation.service");
            await cancellation.cancelRestore(restore.organizationId, restore.id);
            return;
        }
        if (restore.status === "PREPARING") {
            if (restore.updatedAt.getTime() < Date.now() - QUIET_MS) await this.recoverPreparing(restore.id);
            return;
        }
        if (restore.status !== "RUNNING") return;
        const task = restore.taskId ? await dataAccess.client.task.findUnique({ where: { id: restore.taskId } }) : null;
        if (!task) {
            if (restore.updatedAt.getTime() < Date.now() - QUIET_MS)
                await failRestoreRun(restore.id, "RESTORE_RUNNER_MISSING", RESTORE_INCOMPLETE);
            return;
        }
        if (!task.finishedAt) {
            if (task.createdAt.getTime() < Date.now() - RUNNER_TIMEOUT_SECONDS * 1_000 - RUNNER_DEADLINE_GRACE_MS) {
                await failRestoreRun(restore.id, "RUNNER_DEADLINE_EXCEEDED", RESTORE_INCOMPLETE);
                await taskService.cancel(task.id);
            }
            return;
        }
        await this.recordEnd(restore.id, task);
    }

    private async recordEnd(restoreId: string, task: Parameters<typeof runnerOutcome>[0]): Promise<void> {
        const restore = await dataAccess.client.restoreRun.findUniqueOrThrow({ where: { id: restoreId } });
        const outcome = runnerOutcome(task);
        if (outcome.completed) {
            const { result } = outcome;
            if (
                result.action !== "RESTORE" ||
                result.runId !== restore.id ||
                result.artifactId !== restore.artifactId
            ) {
                await failRestoreRun(
                    restore.id,
                    "RUNNER_RESULT_MISMATCH",
                    "Fastploy couldn't confirm the restore finished.",
                );
                return;
            }
            await dataAccess.client.restoreRun.updateMany({
                where: { id: restore.id, status: "RUNNING" },
                data: {
                    activeTargetKey: null,
                    errorCode: null,
                    errorMessage: null,
                    durationMs: result.durationMs,
                    finishedAt: result.completedAt,
                    status: "COMPLETED",
                },
            });
            restoreRunChanged(restore.id);
            return;
        }
        const unstartable = unstartableRunnerReason(outcome);
        await failRestoreRun(
            restore.id,
            outcome.errorCode,
            unstartable
                ? `${unstartable} Nothing was changed.`
                : (FAILURE_MESSAGES[outcome.errorCode] ?? RESTORE_FAILED),
        );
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

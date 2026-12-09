import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import taskService from "../runtime/task.service";
import { backupRunChanged, restoreRunChanged } from "./backup-live.utils";
import backupStorageService from "./backup-storage.service";
import backupVerificationLifecycleService from "./backup-verification-lifecycle.service";
import { withFreeRestoreLock } from "./restore-execution.utils";

class BackupOperationCancellationService {
    /** What the runner wrote goes now and again once its task ended. */
    async cancelBackup(organizationId: string, runId: string): Promise<void> {
        const run = await dataAccess.client.backupRun.findFirst({
            where: { id: runId, organizationId },
            include: { policy: { select: { storageConnectionId: true } } },
        });
        if (!run) throw new ServiceException("Backup not found.");
        if (!["PENDING", "RUNNING"].includes(run.status)) {
            throw new ServiceException("Only a running Backup can be stopped.");
        }
        const cancelled = await dataAccess.client.backupRun.updateMany({
            where: { id: run.id, status: { in: ["PENDING", "RUNNING"] } },
            data: {
                errorCode: "CANCELLED_BY_USER",
                errorMessage: "Cancelled.",
                finishedAt: new Date(),
                status: "CANCELLED",
                activeKey: null,
            },
        });
        backupRunChanged(run.id);
        if (cancelled.count !== 1) throw new ServiceException("This Backup is finishing and can't be stopped.");
        if (run.taskId) await taskService.cancel(run.taskId);
        await backupStorageService
            .removeRun(
                { id: run.policyId, organizationId, storageConnectionId: run.policy.storageConnectionId },
                run.id,
            )
            .catch((error) =>
                console.error("[Backups] What a stopped Backup wrote could not be deleted.", run.id, error),
            );
    }

    async cancelRestore(organizationId: string, restoreId: string): Promise<void> {
        return withFreeRestoreLock(restoreId, () => this.cancelRestoreLocked(organizationId, restoreId));
    }

    private async cancelRestoreLocked(organizationId: string, restoreId: string): Promise<void> {
        const restore = await dataAccess.client.restoreRun.findFirst({ where: { id: restoreId, organizationId } });
        if (!restore) throw new ServiceException("Restore not found.");
        if (!["PREPARING", "PENDING", "RUNNING", "CANCELLING"].includes(restore.status)) {
            throw new ServiceException("Only a running restore can be stopped.");
        }
        if (restore.status === "RUNNING" && !restore.taskId)
            throw new ServiceException("This restore can't be stopped right now.");
        const claimed = await dataAccess.client.restoreRun.updateMany({
            where: {
                id: restore.id,
                organizationId,
                status: { in: ["PREPARING", "PENDING", "RUNNING", "CANCELLING"] },
            },
            data: {
                errorCode: "CANCELLED_BY_USER",
                errorMessage: "Stopping…",
                status: "CANCELLING",
            },
        });
        restoreRunChanged(restore.id);
        if (claimed.count !== 1) throw new ServiceException("This restore is finishing and can't be stopped.");
        if (restore.preRestoreBackupRunId) {
            await this.cancelSafetyBackup(organizationId, restore.preRestoreBackupRunId);
        }
        if (restore.taskId) {
            // The restore stays CANCELLING until its task ended; the worker finishes stopping it then.
            await taskService.cancel(restore.taskId);
            const task = await dataAccess.client.task.findUnique({ where: { id: restore.taskId } });
            if (task && !task.finishedAt) return;
        }
        await dataAccess.client.restoreRun.update({
            where: { id: restore.id, status: "CANCELLING" },
            data: {
                activeTargetKey: null,
                errorCode: "CANCELLED_BY_USER",
                errorMessage: "Cancelled.",
                finishedAt: new Date(),
                status: "CANCELLED",
            },
        });
        restoreRunChanged(restore.id);
    }

    private async cancelSafetyBackup(organizationId: string, runId: string): Promise<void> {
        const safety = await dataAccess.client.backupRun.findFirst({
            where: { id: runId, organizationId },
        });
        if (safety && ["PENDING", "RUNNING"].includes(safety.status)) {
            await this.cancelBackup(organizationId, safety.id);
        }
    }

    async cancelVerification(organizationId: string, verificationId: string): Promise<void> {
        const verification = await dataAccess.client.backupVerification.findFirst({
            where: { id: verificationId, artifact: { run: { organizationId } } },
        });
        if (!verification) throw new ServiceException("Test restore not found.");
        if (!["PENDING", "RUNNING"].includes(verification.status)) {
            throw new ServiceException("Only a running test restore can be stopped.");
        }
        // A Volume Backup's Test restore can stop while its throwaway Volume is still being made.
        if (!verification.taskId && !verification.volumeHandle)
            throw new ServiceException("This test restore can't be stopped right now.");
        if (verification.taskId) await taskService.cancel(verification.taskId);
        await dataAccess.client.backupVerification.update({
            where: { id: verification.id },
            data: {
                activeKey: null,
                errorCode: "CANCELLED_BY_USER",
                errorMessage: "Cancelled.",
                finishedAt: new Date(),
                status: "CANCELLED",
            },
        });
        await backupVerificationLifecycleService.release(verification.id);
    }
}

const backupOperationCancellationService = new BackupOperationCancellationService();
export default backupOperationCancellationService;

import dataAccess from "@/server/adapters/db.client";
import backupRunReconcilerService from "@/server/backups/backup-run-reconciler.service";
import backupVerificationReconcilerService from "@/server/backups/backup-verification-reconciler.service";
import restoreRunReconcilerService from "@/server/backups/restore-run-reconciler.service";
import volumeRestoreService from "@/server/backups/volume-restore.service";

/** The minute tick reconciles every open task, so a lost signal or a task that never ended only delays it. */
class BackupTasksService {
    async recordEnded(taskId: string): Promise<void> {
        const [run, verification, restore] = await Promise.all([
            dataAccess.client.backupRun.findFirst({ where: { taskId }, select: { id: true } }),
            dataAccess.client.backupVerification.findFirst({ where: { taskId }, select: { id: true } }),
            dataAccess.client.restoreRun.findFirst({ where: { taskId }, select: { id: true, volumePhase: true } }),
        ]);
        if (run) await backupRunReconcilerService.reconcile(run.id);
        if (verification) await backupVerificationReconcilerService.reconcile(verification.id);
        if (restore?.volumePhase) await volumeRestoreService.reconcile(restore.id);
        else if (restore) await restoreRunReconcilerService.reconcile(restore.id);
    }

    async reconcileOpen(): Promise<void> {
        await backupRunReconcilerService.reconcileOpen();
        await backupVerificationReconcilerService.reconcileOpen();
        await restoreRunReconcilerService.reconcileOpen();
        await volumeRestoreService.reconcileOpen();
    }
}

const backupTasksService = new BackupTasksService();
export default backupTasksService;

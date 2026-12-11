import dataAccess from "@/server/adapters/db.client";
import postgresUpgradeService from "@/server/apps/postgres-upgrade.service";
import backupRunReconcilerService from "@/server/backups/backup-run-reconciler.service";
import backupVerificationReconcilerService from "@/server/backups/backup-verification-reconciler.service";
import restoreRunReconcilerService from "@/server/backups/restore-run-reconciler.service";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import { runSteps } from "@/server/utils/pass.utils";

/** The minute tick reconciles every open task, so a lost signal or a task that never ended only delays it. */
class BackupTasksService {
    async recordEnded(taskId: string): Promise<void> {
        const [run, verification, restore, upgrade] = await Promise.all([
            dataAccess.client.backupRun.findFirst({ where: { taskId }, select: { id: true } }),
            dataAccess.client.backupVerification.findFirst({ where: { taskId }, select: { id: true } }),
            dataAccess.client.restoreRun.findFirst({ where: { taskId }, select: { id: true, volumePhase: true } }),
            dataAccess.client.postgresUpgrade.findFirst({ where: { taskId }, select: { id: true } }),
        ]);
        if (run) await backupRunReconcilerService.reconcile(run.id);
        if (verification) await backupVerificationReconcilerService.reconcile(verification.id);
        if (restore?.volumePhase) await volumeRestoreService.reconcile(restore.id);
        else if (restore) await restoreRunReconcilerService.reconcile(restore.id);
        if (upgrade) await postgresUpgradeService.reconcile(upgrade.id);
    }

    async reconcileOpen(): Promise<void> {
        await runSteps({
            "[Backups] The open Backups were not reconciled.": () => backupRunReconcilerService.reconcileOpen(),
            "[Backups] The open Test restores were not reconciled.": () =>
                backupVerificationReconcilerService.reconcileOpen(),
            "[Backups] The open restores were not reconciled.": () => restoreRunReconcilerService.reconcileOpen(),
            "[Backups] The open Volume restores were not reconciled.": () => volumeRestoreService.reconcileOpen(),
        });
    }
}

const backupTasksService = new BackupTasksService();
export default backupTasksService;

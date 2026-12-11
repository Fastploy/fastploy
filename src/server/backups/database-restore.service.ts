import { randomUUID } from "node:crypto";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils } from "../apps/app-template.utils";
import postgresExtensionService from "../apps/postgres-extension.service";
import appDeploymentService from "../deployments/app-deployment.service";
import taskService from "../runtime/task.service";
import volumeService from "../runtime/volume.service";
import { CryptoUtils } from "../utils/crypto.utils";
import { lockArtifactForUse, lockSourceAppForRestore } from "./backup-artifact-fence.utils";
import backupExecutionService from "./backup-execution.service";
import { restoreRunChanged } from "./backup-live.utils";
import backupPolicyUtils, { restorableSchedules } from "./backup-policy.utils";
import { backupRunnerDatabase } from "./backup-runner-input.utils";
import backupStorageService from "./backup-storage.service";
import { RUNNER_TIMEOUT_SECONDS, restoreTaskSource, runnerContainer } from "./backup-task.utils";
import { failRestoreRun, withFreeRestoreLock, withRestoreLock } from "./restore-execution.utils";
import { tooLargeForVolumeWords } from "./restore-room.utils";
import restoreRunContextService from "./restore-run-context.service";
import volumeRestoreService from "./volume-restore.service";

class DatabaseRestoreService {
    async rollback(organizationId: string, restoreId: string) {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { id: restoreId, organizationId, status: "COMPLETED" },
            select: { preRestoreArtifactId: true, targetAppId: true },
        });
        if (!restore?.preRestoreArtifactId || !restore.targetAppId) {
            throw new ServiceException("The data saved before this restore is no longer available.");
        }
        return this.start(organizationId, restore.preRestoreArtifactId, restore.targetAppId);
    }

    async start(
        organizationId: string,
        artifactId: string,
        targetAppId: string,
        options: { mode?: "RECOVERY_POINT" | "LATEST" | "POINT_IN_TIME"; targetTime?: Date } = {},
    ) {
        const source = await dataAccess.client.backupArtifact.findFirst({
            where: { id: artifactId, run: { organizationId, status: "COMPLETED" }, deletedAt: null },
            select: { kind: true },
        });
        if (source?.kind?.startsWith("POSTGRES_PHYSICAL_"))
            return volumeRestoreService.startPostgres(organizationId, artifactId, targetAppId, options);
        if (options.mode && options.mode !== "RECOVERY_POINT") {
            throw new ServiceException("Point-in-time restore needs continuous PostgreSQL Backups.");
        }
        const [artifact, targetApp] = await Promise.all([
            this.getSourceArtifact(organizationId, artifactId),
            appService.getExtendedForExecution(targetAppId),
        ]);
        if (targetApp.project.organizationId !== organizationId) throw new ServiceException("Database not found.");
        const targetSource = backupPolicyUtils.databaseSource(targetApp.appType, targetApp.containerImageSource);
        if (targetSource.engine !== artifact.run.policy.databaseEngine) {
            throw new ServiceException("Choose a database of the same type.");
        }
        backupPolicyUtils.assertRestorableInto(
            targetSource.engine,
            artifact.run.policy.databaseVersion,
            targetSource.version,
        );
        // A restore into another database reads the schedule's storage from that database's Environment.
        backupPolicyUtils.assertMayHoldStorageKey(artifact.run.policy.storageConnection, targetApp);
        await this.assertFits(artifact.id, targetApp.id);
        const safetyPolicy = await dataAccess.client.backupPolicy.findFirst({
            where: {
                appId: targetApp.id,
                enabled: true,
                kind: "DATABASE_LOGICAL",
                organizationId,
                deletedAt: null,
            },
            orderBy: { createdAt: "asc" },
            select: { id: true },
        });
        if (!safetyPolicy) {
            throw new ServiceException("Enable a database Backup schedule before restoring this App.");
        }
        let restore = await this.createRestore(organizationId, artifact.id, targetApp);
        try {
            restore = await withFreeRestoreLock(restore.id, async () => {
                const preparing = await dataAccess.client.restoreRun.findFirst({
                    where: { id: restore.id, status: "PREPARING" },
                    select: { id: true },
                });
                if (!preparing) throw new ServiceException("This restore was stopped.");
                const safetyRun = await backupExecutionService.startSafety(organizationId, safetyPolicy.id);
                return dataAccess.client.restoreRun.update({
                    where: { id: restore.id, status: "PREPARING" },
                    data: { preRestoreBackupRunId: safetyRun.id },
                });
            });
            return restore;
        } catch (error) {
            await failRestoreRun(
                restore.id,
                "SAFETY_BACKUP_FAILED",
                "Couldn't save a copy before restoring. Nothing was changed.",
            );
            throw error;
        }
    }

    /** The restore empties the database first, so one measured larger than its Volume would leave it half restored. */
    private async assertFits(artifactId: string, targetAppId: string) {
        const [measured, volume] = await Promise.all([
            dataAccess.client.backupVerification.findFirst({
                where: { artifactId, restoreVerified: true, restoredSizeBytes: { not: null } },
                orderBy: { finishedAt: "desc" },
                select: { restoredSizeBytes: true },
            }),
            volumeService.dataVolumeOf(targetAppId),
        ]);
        const size = Number(measured?.restoredSizeBytes ?? 0);
        if (volume && size > volume.imageBytes)
            throw new ServiceException(tooLargeForVolumeWords(size, volume.imageBytes));
    }

    private async createRestore(organizationId: string, artifactId: string, targetApp: AppExtendedModel) {
        const restoreId = randomUUID();
        try {
            return await appDeploymentService.withAppLock(targetApp.id, () =>
                dataAccess.client.$transaction(async (tx) => {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${targetApp.id}, 0))`;
                    await appDeploymentService.assertNotHeld(targetApp.id, tx);
                    await lockArtifactForUse(tx, artifactId);
                    await lockSourceAppForRestore(tx, artifactId);
                    const current = await tx.app.findFirst({
                        where: {
                            id: targetApp.id,
                            deletionStatus: null,
                            project: { organizationId },
                            environmentId: targetApp.environmentId,
                            appType: targetApp.appType,
                        },
                        select: { id: true },
                    });
                    if (!current) throw new ServiceException("The database changed. Choose it again.");
                    await tx.appDeployment.updateMany({
                        where: { appId: targetApp.id, status: { in: ["PENDING", "BUILDING"] } },
                        data: { status: "SUPERSEDED" },
                    });
                    return tx.restoreRun.create({
                        data: {
                            id: restoreId,
                            activeTargetKey: `database:${targetApp.id}`,
                            organizationId,
                            computeId: targetApp.environment.computeId,
                            artifactId,
                            targetEnvironmentId: targetApp.environmentId,
                            targetAppId: targetApp.id,
                            status: "PREPARING",
                        },
                    });
                }),
            );
        } catch (error) {
            if ((error as { code?: string }).code === "P2002") {
                throw new ServiceException("A restore is already running for this database.");
            }
            throw error;
        }
    }

    async continueAfterSafetyBackup(backupRunId: string): Promise<void> {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { preRestoreBackupRunId: backupRunId, status: "PREPARING" },
            include: { preRestoreBackupRun: { include: { artifact: true } } },
        });
        const safetyArtifact = restore?.preRestoreBackupRun?.artifact;
        if (!restore || !safetyArtifact?.completedAt || restore.preRestoreBackupRun?.status !== "COMPLETED") return;
        await dataAccess.client.restoreRun.update({
            where: { id: restore.id },
            data: { preRestoreArtifactId: safetyArtifact.id },
        });
        restoreRunChanged(restore.id);
        await this.schedule(restore.organizationId, restore.id);
    }

    async failAfterSafetyBackup(backupRunId: string): Promise<void> {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: {
                preRestoreBackupRunId: backupRunId,
                status: "PREPARING",
                preRestoreBackupRun: { status: { in: ["FAILED", "CANCELLED"] } },
            },
            select: { id: true },
        });
        if (!restore) return;
        await failRestoreRun(
            restore.id,
            "SAFETY_BACKUP_FAILED",
            "Saving a copy before restoring failed. Nothing was changed.",
        );
    }

    private async schedule(organizationId: string, restoreId: string): Promise<void> {
        return withRestoreLock(restoreId, () => this.scheduleLocked(organizationId, restoreId));
    }

    /**
     * The Backup's catalog extensions are mounted into the target first, so its data's extensions come back; the
     * runner's credential only reads the schedule's Backups.
     */
    private async scheduleLocked(organizationId: string, restoreId: string): Promise<void> {
        try {
            const { restore, targetApp, spec } = await this.prepareRestore(organizationId, restoreId);
            await postgresExtensionService.mountForRestore(targetApp.id, restore.artifact.postgresExtensions);
            const task = await taskService.startOwn({
                appId: targetApp.id,
                source: restoreTaskSource(restore.id),
                timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
                placement: "APP",
                needs: [],
                main: runnerContainer(spec),
                sidecars: [],
            });
            const started = await dataAccess.client.restoreRun.updateMany({
                where: { id: restore.id, status: "PREPARING" },
                data: { status: "RUNNING", startedAt: new Date(), taskId: task.id },
            });
            restoreRunChanged(restore.id);
            if (started.count !== 1) await taskService.cancel(task.id);
        } catch (error) {
            await failRestoreRun(
                restoreId,
                "SCHEDULE_FAILED",
                error instanceof ServiceException
                    ? `Couldn't start the restore: ${error.message} Nothing was changed.`
                    : "Couldn't start the restore on your Compute. Nothing was changed. Try again.",
            );
            throw error;
        }
    }

    private async prepareRestore(organizationId: string, restoreId: string) {
        const restore = await restoreRunContextService.getPreparing(organizationId, restoreId);
        if (!restore?.targetAppId || !restore.artifact.objectKey || !restore.artifact.run.policy.databaseEngine) {
            throw new ServiceException("Restore is not ready.");
        }
        const targetApp = await appService.getExtendedForExecution(restore.targetAppId);
        if (targetApp.project.organizationId !== organizationId) throw new ServiceException("Database not found.");
        const targetSource = backupPolicyUtils.databaseSource(targetApp.appType, targetApp.containerImageSource);
        if (targetSource.engine !== restore.artifact.run.policy.databaseEngine) {
            throw new ServiceException("Choose a database of the same type.");
        }
        const targetDatabase = AppTemplateUtils.getDatabaseModelFromApp(targetApp);
        const { policy } = restore.artifact.run;
        const spec = backupRunSpecModel.parse({
            version: 1,
            action: "RESTORE",
            engine: targetSource.engine,
            organizationId,
            computeId: targetApp.environment.computeId,
            environmentId: targetApp.environmentId,
            policyId: policy.id,
            runId: restore.id,
            artifactId: restore.artifact.id,
            objectKey: restore.artifact.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            database: {
                ...backupRunnerDatabase(targetDatabase, targetSource.version, targetSource.engine),
                sourceName: restore.artifact.sourceDatabaseName ?? undefined,
            },
            storage: await backupStorageService.runCredentials(policy, "RESTORE", restore.id, targetApp.id),
        });
        return { restore, targetApp, spec };
    }

    private async getSourceArtifact(organizationId: string, artifactId: string) {
        const artifact = await dataAccess.client.backupArtifact.findFirst({
            where: {
                id: artifactId,
                kind: "DATABASE_LOGICAL",
                completedAt: { not: null },
                deletedAt: null,
                run: { organizationId, status: "COMPLETED", policy: restorableSchedules() },
            },
            include: {
                run: {
                    include: {
                        policy: {
                            include: {
                                storageConnection: {
                                    select: { name: true, managed: true, endpoint: true, roleArn: true },
                                },
                            },
                        },
                    },
                },
            },
        });
        if (!artifact?.objectKey || !artifact.run.policy.databaseEngine) {
            throw new ServiceException("This Backup is no longer available.");
        }
        return artifact;
    }
}

const databaseRestoreService = new DatabaseRestoreService();
export default databaseRestoreService;

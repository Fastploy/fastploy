import { randomUUID } from "node:crypto";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import appDeploymentService from "../deployments/app-deployment.service";
import volumeService from "../runtime/volume.service";
import { RESTORE_RESERVE } from "../runtime/volume.utils";
import { lockArtifactForUse, lockSourceAppForRestore } from "./backup-artifact-fence.utils";
import backupExecutionService from "./backup-execution.service";
import { restoreRunChanged } from "./backup-live.utils";
import backupPolicyUtils from "./backup-policy.utils";
import databaseRestoreRunService from "./database-restore-run.service";
import { failRestoreRun, unchangedWords, withFreeRestoreLock, withRestoreLock } from "./restore-execution.utils";
import { tooLargeForVolumeWords } from "./restore-room.utils";
import volumeRestoreService from "./volume-restore.service";

class DatabaseRestoreService {
    async rollback(organizationId: string, restoreId: string) {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: {
                id: restoreId,
                organizationId,
                OR: [{ status: "COMPLETED" }, { status: { in: ["FAILED", "CANCELLED"] }, databaseEmptied: true }],
            },
            select: { preRestoreArtifactId: true, targetAppId: true, databaseEmptied: true },
        });
        if (!restore?.preRestoreArtifactId || !restore.targetAppId) {
            throw new ServiceException("The data saved before this restore is no longer available.");
        }
        return restore.databaseEmptied
            ? this.putBack(organizationId, restore.preRestoreArtifactId, restore.targetAppId)
            : this.start(organizationId, restore.preRestoreArtifactId, restore.targetAppId);
    }

    /** The restore left the database empty or half filled, so nothing in it is worth saving first. */
    private async putBack(organizationId: string, savedArtifactId: string, targetAppId: string) {
        const targetApp = await appService.getExtendedForExecution(targetAppId);
        if (targetApp.project.organizationId !== organizationId) throw new ServiceException("Database not found.");
        const restore = await this.createRestore(organizationId, savedArtifactId, targetApp, {
            status: "RUNNING",
            puttingBack: true,
            preRestoreArtifactId: savedArtifactId,
        });
        try {
            await databaseRestoreRunService.proceed(restore.id);
        } catch (error) {
            await failRestoreRun(
                restore.id,
                "SCHEDULE_FAILED",
                error instanceof ServiceException
                    ? `Couldn't start putting back the saved data: ${error.message}`
                    : "Couldn't start putting back the saved data on your Compute. Try again.",
            );
            throw error;
        }
        return restore;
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
        await this.assertFits(artifact, targetApp.id);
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
            throw new ServiceException(
                `${targetApp.name} needs a Database backup schedule that is on, as Fastploy saves its data before it replaces it. Add one or turn it on under its Backups, then restore again.`,
            );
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

    /**
     * Refuses what can't fit before the database is saved. The runner finds out the exact room before it empties the
     * database (database-restore-run.service.ts).
     */
    private async assertFits(artifact: { id: string; fileBytes: bigint | null }, targetAppId: string) {
        const [measured, volume] = await Promise.all([
            dataAccess.client.backupVerification.findFirst({
                where: { artifactId: artifact.id, restoreVerified: true, restoredSizeBytes: { not: null } },
                orderBy: { finishedAt: "desc" },
                select: { restoredSizeBytes: true },
            }),
            volumeService.dataVolumeOf(targetAppId),
        ]);
        const size = Number(artifact.fileBytes ?? measured?.restoredSizeBytes ?? 0);
        if (!volume?.serverId || size <= volume.imageBytes) return;
        const growth = size - volume.imageBytes;
        const short = await volumeService.restoreShortage(dataAccess.client, volume.serverId, {
            imageBytes: growth,
            writtenBytes: growth,
            reserve: RESTORE_RESERVE,
        });
        if (short)
            throw new ServiceException(
                `${tooLargeForVolumeWords(size, volume.imageBytes, short)} Nothing was changed.`,
            );
    }

    private async createRestore(
        organizationId: string,
        artifactId: string,
        targetApp: AppExtendedModel,
        begins: { status: string; puttingBack?: true; preRestoreArtifactId?: string } = { status: "PREPARING" },
    ) {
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
                            ...begins,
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
        return withRestoreLock(restoreId, () => this.startPrepared(organizationId, restoreId));
    }

    /** Starts the task of a PREPARING restore, under its restore lock. */
    async startPrepared(organizationId: string, restoreId: string): Promise<void> {
        try {
            const restore = await databaseRestoreRunService.find(organizationId, restoreId, "PREPARING");
            if (!restore) throw new ServiceException("Restore is not ready.");
            await databaseRestoreRunService.start(restore);
        } catch (error) {
            const run = await dataAccess.client.restoreRun.findUnique({
                where: { id: restoreId },
                select: { intoNewDatabase: true },
            });
            const unchanged = unchangedWords(run?.intoNewDatabase ?? false);
            await failRestoreRun(
                restoreId,
                "SCHEDULE_FAILED",
                error instanceof ServiceException
                    ? `Couldn't start the restore: ${error.message} ${unchanged}`
                    : `Couldn't start the restore on your Compute. ${unchanged}${run?.intoNewDatabase ? "" : " Try again."}`,
            );
            throw error;
        }
    }

    async getSourceArtifact(organizationId: string, artifactId: string) {
        const artifact = await dataAccess.client.backupArtifact.findFirst({
            where: {
                id: artifactId,
                kind: "DATABASE_LOGICAL",
                completedAt: { not: null },
                deletedAt: null,
                run: { organizationId, status: "COMPLETED", policy: { deletedAt: null } },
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

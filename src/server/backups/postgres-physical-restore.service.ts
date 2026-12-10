import type { RestoreRun } from "@prisma/client";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils } from "../apps/app-template.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import backupPolicyUtils from "./backup-policy.utils";
import { backupRunnerDatabase, backupRunnerRestoreArtifacts } from "./backup-runner-input.utils";
import backupStorageService from "./backup-storage.service";
import { assertPostgresBackupIdentity } from "./postgres-backup-identity.utils";
import postgresPhysicalChainService from "./postgres-physical-chain.service";
import { walGenerationPrefix } from "./postgres-wal-stream.utils";

const POSTGRES_VOLUME_PATH = "/var/lib/fp-postgres";
const POSTGRES_USER = { uid: 70, gid: 70 };

export type RecoveryMode = "RECOVERY_POINT" | "LATEST" | "POINT_IN_TIME";

/**
 * The Volume is saved first and swapped in one transaction, and Undo restore brings the saved one back. Whatever
 * replaces the database's data starts the policy's next WAL generation.
 */
class PostgresPhysicalRestoreService {
    async plan(
        organizationId: string,
        artifactId: string,
        targetAppId: string,
        options: { mode?: RecoveryMode; targetTime?: Date } = {},
    ) {
        const { tip, policy } = await postgresPhysicalChainService.resolveWithPolicy(organizationId, artifactId);
        if (!policy?.appId || policy.appId !== targetAppId)
            throw new ServiceException("Restore into the database this Backup came from.");
        const app = await appService.getExtendedForExecution(targetAppId);
        assertPostgresBackupIdentity(
            tip?.sourceIdentityFingerprint,
            CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            AppTemplateUtils.getDatabaseModelFromApp(app),
        );
        const mode = options.mode ?? "RECOVERY_POINT";
        const targetTime = mode === "POINT_IN_TIME" ? options.targetTime : undefined;
        validateRecoveryTarget(mode, targetTime, tip?.completedAt);
        if (mode !== "RECOVERY_POINT" && !tip?.walGeneration)
            throw new ServiceException("This Backup has no WAL to replay. Restore it as it was taken.");
        const volume = app.appVolumes.find(({ containerMountPath }) => containerMountPath === POSTGRES_VOLUME_PATH);
        if (app.replicas !== 1 || app.autoscalingEnabled || !volume || volume.sharedVolumeId)
            throw new ServiceException("To restore, run one replica on its own Volume, with autoscaling off.");
        return {
            volumeId: volume.id,
            environmentId: app.environmentId,
            recoveryMode: mode,
            recoveryTargetTime: targetTime,
        };
    }

    /** With `savedVolumePath`, the runner replays the WAL to where the database stopped, read from the copy there. */
    async taskSpec(restore: RestoreRun, volumePath: string, appId: string, savedVolumePath?: string) {
        const chain = await postgresPhysicalChainService.resolve(restore.organizationId, restore.artifactId ?? "");
        const tip = chain.at(-1);
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { id: tip?.run.policyId, organizationId: restore.organizationId, kind: "POSTGRES_PHYSICAL" },
        });
        if (!tip?.objectKey || !policy?.appId) throw new ServiceException("This Backup is no longer available.");
        const app = await appService.getExtendedForExecution(policy.appId);
        const includeWal = restore.recoveryMode !== "RECOVERY_POINT";
        return backupRunSpecModel.parse({
            version: 1,
            action: "PHYSICAL_RESTORE",
            engine: "POSTGRESQL",
            organizationId: restore.organizationId,
            computeId: restore.computeId,
            environmentId: restore.targetEnvironmentId,
            policyId: policy.id,
            runId: restore.id,
            artifactId: tip.id,
            objectKey: tip.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            database: backupRunnerDatabase(AppTemplateUtils.getDatabaseModelFromApp(app), policy.databaseVersion),
            volume: { path: volumePath },
            storage: await backupStorageService.runCredentials(policy, "RESTORE", restore.id, appId),
            physicalRestore: {
                artifacts: backupRunnerRestoreArtifacts(chain),
                includeWal,
                walObjectPrefix:
                    includeWal && tip.walGeneration
                        ? walGenerationPrefix(
                              backupPolicyUtils.walPrefix(restore.organizationId, policy.id),
                              tip.walGeneration,
                          )
                        : undefined,
                recoveryTargetTime:
                    restore.recoveryMode === "POINT_IN_TIME" ? restore.recoveryTargetTime?.toISOString() : undefined,
                savedVolumePath,
                ownerUid: POSTGRES_USER.uid,
                ownerGid: POSTGRES_USER.gid,
            },
        });
    }
}

function validateRecoveryTarget(mode: RecoveryMode, targetTime?: Date, completedAt?: Date | null): void {
    if (!["RECOVERY_POINT", "LATEST", "POINT_IN_TIME"].includes(mode))
        throw new ServiceException("Choose a time after this Backup.");
    if (mode !== "POINT_IN_TIME") return;
    if (
        !targetTime ||
        Number.isNaN(targetTime.getTime()) ||
        targetTime > new Date() ||
        targetTime < (completedAt ?? new Date(0))
    )
        throw new ServiceException("Choose a time after this Backup.");
}

const postgresPhysicalRestoreService = new PostgresPhysicalRestoreService();
export default postgresPhysicalRestoreService;

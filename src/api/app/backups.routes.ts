import { authorize } from "@/api/authorize";
import { bind } from "@/api/bind";
import { requireApiAppAccess } from "@/api/v1/app/app-access";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import appSourceOwnershipService from "@/server/apps/app-source-ownership.service";
import backupCatalogService from "@/server/backups/backup-catalog.service";
import backupExecutionService from "@/server/backups/backup-execution.service";
import backupOperationCancellationService from "@/server/backups/backup-operation-cancellation.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import backupRecoveryPackageService from "@/server/backups/backup-recovery-package.service";
import backupVerificationService from "@/server/backups/backup-verification.service";
import databaseRestoreService from "@/server/backups/database-restore.service";
import { auditRestoreRequest } from "@/server/backups/restore-audit.utils";
import volumeBackupService from "@/server/backups/volume-backup.service";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import objectStorageConnectionService from "@/server/connections/object-storage-connection.service";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { backupsContracts as contracts } from "@/shared/contracts/app/backups";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

async function backupableApps(session: UserSession) {
    const apps = await appService.getAllForOrganization(session.organizationId);
    return apps.filter(
        (app) =>
            UserGroupUtils.sessionHasWriteAccessForApp(session, app.id) &&
            (app.appType !== "APP" || app.appVolumes.some((volume) => !volume.sharedVolumeId)),
    );
}

/** A deleted schedule is found, so the service says it is gone. */
async function policyOfApp(identity: RequesterIdentity, appId: string, policyId: string) {
    await requireApiAppAccess(identity, appId, "write");
    const policy = await dataAccess.client.backupPolicy.findFirst({
        where: { id: policyId, appId, organizationId: identity.session.organizationId },
        select: { id: true, appId: true, kind: true, deletedAt: true },
    });
    if (!policy?.appId) throw new ApiNotFoundException();
    return { ...policy, appId: policy.appId };
}

export const backupsRoutes = [
    bind(contracts.listBackups, async ({ identity: { session } }) => {
        const [rows, apps, storage] = await Promise.all([
            backupCatalogService.getRows(session.organizationId),
            backupableApps(session),
            objectStorageConnectionService.getAll(session.organizationId),
        ]);
        return {
            rows,
            apps,
            storageConnections: storage.map(({ id, name, managed }) => ({ id, name, managed })),
        };
    }),
    bind(contracts.restoreDatabaseBackup, async ({ identity, params: { recoveryPointId }, body }) => {
        const { session } = identity;
        await requireApiAppAccess(identity, body.targetAppId, "write");
        await auditRestoreRequest(
            session,
            { action: "backup.restore.start", targetType: "APP", targetId: body.targetAppId },
            { artifactId: recoveryPointId, mode: body.mode, ...(body.targetTime && { targetTime: body.targetTime }) },
            () =>
                databaseRestoreService.start(session.organizationId, recoveryPointId, body.targetAppId, {
                    mode: body.mode,
                    targetTime: body.targetTime ? new Date(body.targetTime) : undefined,
                }),
        );
        return undefined;
    }),
    bind(contracts.restoreVolumeBackup, async ({ identity, params: { recoveryPointId }, body: { volumeId } }) => {
        const { session } = identity;
        const volume = await dataAccess.client.appVolume.findFirst({
            where: { id: volumeId, app: { project: { organizationId: session.organizationId } } },
            select: { appId: true },
        });
        if (!volume) throw new ApiNotFoundException();
        await requireApiAppAccess(identity, volume.appId, "write");
        await auditRestoreRequest(
            session,
            { action: "backup.volume_restore.start", targetType: "VOLUME", targetId: volumeId },
            { artifactId: recoveryPointId },
            () => volumeRestoreService.start(session.organizationId, recoveryPointId, volumeId),
        );
        return undefined;
    }),
    bind(contracts.rollbackRestore, async ({ identity: { session }, params: { restoreRunId }, resolved }) => {
        await auditRestoreRequest(
            session,
            { action: "backup.restore.rollback", targetType: "APP", targetId: resolved.row.targetAppId ?? "" },
            { rolledBackRestoreId: restoreRunId },
            () =>
                resolved.row.volumePhase
                    ? volumeRestoreService.undo(session.organizationId, restoreRunId)
                    : databaseRestoreService.rollback(session.organizationId, restoreRunId),
        );
        return undefined;
    }),
    bind(contracts.cancelRestore, async ({ identity: { session }, params: { restoreRunId }, resolved }) => {
        await auditRestoreRequest(
            session,
            { action: "backup.restore.cancel", targetType: "APP", targetId: resolved.row.targetAppId ?? "" },
            { restoreId: restoreRunId },
            async () => {
                if (resolved.row.volumePhase) await volumeRestoreService.cancel(session.organizationId, restoreRunId);
                else await backupOperationCancellationService.cancelRestore(session.organizationId, restoreRunId);
                return undefined;
            },
        );
        return undefined;
    }),
    bind(contracts.verifyBackup, async ({ identity, params: { recoveryPointId } }) => {
        await backupVerificationService.start(identity.session.organizationId, recoveryPointId);
        return undefined;
    }),
    bind(contracts.cancelBackupRun, async ({ identity, params: { backupRunId } }) => {
        await backupOperationCancellationService.cancelBackup(identity.session.organizationId, backupRunId);
        return undefined;
    }),
    bind(contracts.cancelVerification, async ({ identity, params: { verificationId } }) => {
        await authorize(identity, { kind: "backups" });
        const found = await dataAccess.client.backupVerification.count({
            where: { id: verificationId, artifact: { run: { organizationId: identity.session.organizationId } } },
        });
        if (found === 0) throw new ApiNotFoundException();
        await backupOperationCancellationService.cancelVerification(identity.session.organizationId, verificationId);
        return undefined;
    }),
    bind(contracts.exportRecoveryPackage, async ({ identity, params: { policyId } }) => ({
        recoveryPackage: await backupRecoveryPackageService.export(identity.session.organizationId, policyId),
    })),
    bind(contracts.saveBackupPolicy, async ({ identity, params: { appId }, body }) => {
        await appSourceOwnershipService.assertBackupsEditable(dataAccess.client, appId, body.kind);
        const saved = await backupPolicyService.save(identity.session.organizationId, { ...body, appId });
        return { policyId: saved.id };
    }),
    bind(contracts.deleteBackupPolicy, async ({ identity, params: { appId, policyId } }) => {
        const policy = await policyOfApp(identity, appId, policyId);
        await appSourceOwnershipService.assertBackupsEditable(dataAccess.client, policy.appId, policy.kind);
        await backupPolicyService.delete(identity.session.organizationId, policyId);
        return undefined;
    }),
    bind(contracts.runBackupPolicy, async ({ identity, params: { appId, policyId } }) => {
        const policy = await policyOfApp(identity, appId, policyId);
        const { organizationId } = identity.session;
        if (policy.deletedAt) throw new ServiceException("Backup schedule not found.");
        if (policy.kind === "DATABASE_LOGICAL" || policy.kind === "POSTGRES_PHYSICAL")
            await backupExecutionService.startManual(organizationId, policyId);
        else if (policy.kind === "VOLUME") await volumeBackupService.startManual(organizationId, policyId);
        else throw new ServiceException("This backup schedule can't run manually. Wait for its next run.");
        return undefined;
    }),
];

import { bind } from "@/api/bind";
import { requireApiAppAccess } from "@/api/v1/app/app-access";
import { appBackupsService } from "@/server/backups/backup-catalog.service";
import databaseRestoreService from "@/server/backups/database-restore.service";
import manualBackupService from "@/server/backups/manual-backup.service";
import newDatabaseRestoreService from "@/server/backups/new-database-restore.service";
import { auditRestoreRequest } from "@/server/backups/restore-audit.utils";
import { originOf } from "@/server/deployments/deployment-origin.utils";
import volumeRelocationService from "@/server/runtime/volume-relocation.service";
import { ensureCreateAppInEnvironment, type RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { backupContracts } from "@/shared/contracts/v1/app-backups";
import { ApiNotFoundException, ForbiddenException } from "@/shared/model/service.exception.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

async function requireBackupAccess(identity: RequesterIdentity, appId: string, access: "read" | "deploy" | "write") {
    if (!UserGroupUtils.sessionHasAccessToBackups(identity.session))
        throw new ForbiddenException("You don't have access to Backups.");
    return requireApiAppAccess(identity, appId, access);
}

export const backupRoutes = [
    bind(backupContracts.listBackups, async ({ params, identity }) => {
        const app = await requireBackupAccess(identity, params.appId, "read");
        return appBackupsService.list(identity.session.organizationId, app.id);
    }),
    bind(backupContracts.startBackup, async ({ params, identity }) => {
        const app = await requireBackupAccess(identity, params.appId, "deploy");
        const run = await manualBackupService.startForApp(identity.session.organizationId, app.id);
        return { backupId: run.id };
    }),
    bind(backupContracts.getBackup, async ({ params, identity }) => {
        const app = await requireBackupAccess(identity, params.appId, "read");
        const backup = await appBackupsService.get(identity.session.organizationId, app.id, params.backupId);
        if (!backup) throw new ApiNotFoundException();
        return backup;
    }),
    bind(backupContracts.restoreBackup, async ({ params, body, identity }) => {
        // Replacing data is destructive, so it takes a full-access key.
        const app = await requireBackupAccess(identity, params.appId, "write");
        const { session } = identity;
        const artifactId = await appBackupsService.restoreSource(session.organizationId, app.id, params.backupId);
        if (!artifactId) throw new ApiNotFoundException();
        const target = restoreTarget(body.to);
        const restore = await auditRestoreRequest(
            session,
            { action: "backup.restore.start", targetType: "APP", targetId: app.id },
            { artifactId, mode: target.mode, ...(body.to && body.to !== "latest" && { targetTime: body.to }) },
            () => databaseRestoreService.start(session.organizationId, artifactId, app.id, target),
        );
        return { restoreId: restore.id };
    }),
    bind(backupContracts.restoreBackupIntoNewDatabase, async ({ params, body, identity }) => {
        const app = await requireBackupAccess(identity, params.appId, "write");
        const { session } = identity;
        const environment = await ensureCreateAppInEnvironment(identity, body.environmentId ?? app.environmentId);
        const artifactId = await appBackupsService.restoreSource(session.organizationId, app.id, params.backupId);
        if (!artifactId) throw new ApiNotFoundException();
        const origin = await originOf(identity, "deploy");
        const restore = await auditRestoreRequest(
            session,
            { action: "backup.restore_new.start", targetType: "ENVIRONMENT", targetId: environment.id },
            { artifactId },
            () =>
                newDatabaseRestoreService.start(session.organizationId, artifactId, {
                    environment,
                    name: body.name,
                    origin,
                }),
        );
        return { restoreId: restore.id, appId: restore.appId, name: restore.name };
    }),
    bind(backupContracts.getServerLoss, async ({ params, identity }) => {
        const app = await requireBackupAccess(identity, params.appId, "read");
        return volumeRelocationService.optionsFor(identity.session.organizationId, app.id);
    }),
    bind(backupContracts.restoreOnAnotherServer, async ({ params, body, identity }) => {
        // Replacing where the data lives is destructive, so it takes a full-access key.
        const app = await requireBackupAccess(identity, params.appId, "write");
        const { session } = identity;
        const recovery = await auditRestoreRequest(
            session,
            { action: "backup.restore_elsewhere.start", targetType: "APP", targetId: app.id },
            { serverId: body.serverId ?? null },
            () =>
                volumeRelocationService.restore(session.organizationId, app.id, {
                    targetServerId: body.serverId,
                    requestedById: session.userId,
                }),
        );
        return { recoveryId: recovery.id };
    }),
    bind(backupContracts.getRestore, async ({ params, identity }) => {
        const app = await requireBackupAccess(identity, params.appId, "read");
        const restore = await appBackupsService.getRestore(identity.session.organizationId, app.id, params.restoreId);
        if (!restore) throw new ApiNotFoundException();
        return restore;
    }),
];

function restoreTarget(to: string | undefined) {
    if (!to) return { mode: "RECOVERY_POINT" as const };
    if (to === "latest") return { mode: "LATEST" as const };
    return { mode: "POINT_IN_TIME" as const, targetTime: new Date(to) };
}

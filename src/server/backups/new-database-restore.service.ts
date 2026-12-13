import { randomUUID } from "node:crypto";
import type { BackupDatabaseEngine } from "@/shared/model/backup-policy-edit.model";
import type { DeploymentOrigin } from "@/shared/model/deployment-info.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import appDeletionService from "../apps/app-deletion.service";
import appTemplateService from "../apps/app-template.service";
import appDeploymentService from "../deployments/app-deployment.service";
import { lockArtifactForUse } from "./backup-artifact-fence.utils";
import { restoreRunChanged } from "./backup-live.utils";
import backupPolicyService from "./backup-policy.service";
import backupPolicyUtils from "./backup-policy.utils";
import databaseRestoreService from "./database-restore.service";
import { NEW_DATABASE_DEPLOY_WITHIN_MS, newDatabasePlan, restoredName } from "./new-database-restore.utils";
import { failRestoreRun, withRestoreLock } from "./restore-execution.utils";

type TargetEnvironment = { id: string; projectId: string; computeId: string; type: string };

/**
 * A database Backup restored into a database Fastploy adds for it, in any Environment: the database the Backup came
 * from, deleted or not, stays as it is. The restore waits until the new database's first Deployment runs, then loads
 * the Backup as a restore into any database does, without saving the empty database first.
 */
class NewDatabaseRestoreService {
    async start(
        organizationId: string,
        artifactId: string,
        target: { environment: TargetEnvironment; name?: string; origin: DeploymentOrigin },
    ) {
        if (target.environment.type === "PREVIEW")
            throw new ServiceException("A Preview takes no databases of its own. Choose another Environment.");
        const source = await dataAccess.client.backupArtifact.findFirst({
            where: { id: artifactId, run: { organizationId } },
            select: { kind: true },
        });
        if (source?.kind?.startsWith("POSTGRES_PHYSICAL_"))
            throw new ServiceException(
                "A continuous Backup restores only into its own database. Restore one of its database Backups into a new database instead.",
            );
        const artifact = await databaseRestoreService.getSourceArtifact(organizationId, artifactId);
        const { policy } = artifact.run;
        const plan = newDatabasePlan(policy.databaseEngine as BackupDatabaseEngine, policy.databaseVersion);
        backupPolicyUtils.assertMayHoldStorageKey(policy.storageConnection, { environment: target.environment });
        const sourceApp = policy.appId
            ? await dataAccess.client.app.findUnique({ where: { id: policy.appId }, select: { name: true } })
            : null;
        const appId = await appTemplateService.createDatabase(target.environment.projectId, target.environment.id, {
            appType: plan.appType,
            name: restoredName(sourceApp?.name, target.name),
            version: plan.postgresMajor?.toString(),
        });
        const restore = await this.record(organizationId, artifact.id, appId, target.environment).catch(
            async (error: unknown) => {
                await appDeletionService
                    .deleteById(appId, { withoutLastBackup: true })
                    .catch((cleanup) =>
                        console.error("[DatabaseRestore] The new database could not be deleted.", appId, cleanup),
                    );
                throw error;
            },
        );
        restoreRunChanged(restore.id);
        await this.deploy(restore.id, appId, target.origin);
        const { name } = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: { name: true },
        });
        return { id: restore.id, appId, name };
    }

    /** Until a restore holds the database, no database is left behind that nobody asked for. */
    private async record(organizationId: string, artifactId: string, appId: string, environment: TargetEnvironment) {
        await backupPolicyService.backUpNewApps(organizationId, [appId]);
        return dataAccess.client.$transaction(async (tx) => {
            await lockArtifactForUse(tx, artifactId);
            return tx.restoreRun.create({
                data: {
                    id: randomUUID(),
                    organizationId,
                    computeId: environment.computeId,
                    artifactId,
                    targetEnvironmentId: environment.id,
                    targetAppId: appId,
                    status: "PREPARING",
                    intoNewDatabase: true,
                },
            });
        });
    }

    /**
     * The database stays when its deploy can't start, so the person can fix and deploy it. A Deployment whose attempt
     * failed is retried for a while before it errs, and `proceed` waits for it as for any other.
     */
    private async deploy(restoreId: string, appId: string, origin: DeploymentOrigin) {
        try {
            await appService.buildAndDeploy(appId, false, undefined, undefined, origin);
        } catch (error) {
            const latest = await dataAccess.client.appDeployment.findFirst({
                where: { appId },
                orderBy: { sequence: "desc" },
                select: { status: true },
            });
            if (latest && latest.status !== "ERROR") return;
            const reason = error instanceof ServiceException ? ` ${error.message}` : "";
            await failRestoreRun(
                restoreId,
                "NEW_DATABASE_NOT_DEPLOYED",
                `Fastploy added the database, but its deploy didn't start.${reason} Deploy it, then restore into it.`,
            );
            throw error;
        }
    }

    /** The worker's tick: the restore starts once the new database runs, and ends when it never will. */
    async proceed(restoreId: string): Promise<void> {
        await withRestoreLock(restoreId, async () => {
            const restore = await dataAccess.client.restoreRun.findFirst({
                where: { id: restoreId, status: "PREPARING", intoNewDatabase: true },
                select: {
                    id: true,
                    organizationId: true,
                    createdAt: true,
                    targetApp: {
                        select: {
                            id: true,
                            deletionStatus: true,
                            deployments: {
                                orderBy: { sequence: "desc" },
                                take: 1,
                                select: { status: true, errorMessage: true },
                            },
                        },
                    },
                },
            });
            if (!restore) return;
            const app = restore.targetApp;
            if (!app || app.deletionStatus)
                return failRestoreRun(
                    restore.id,
                    "NEW_DATABASE_DELETED",
                    "The new database was deleted before the restore started.",
                );
            const [deployment] = app.deployments;
            if (deployment?.status === "APPLIED") return this.begin(restore.organizationId, restore.id, app.id);
            if (deployment?.status === "ERROR" || deployment?.status === "CANCELLED")
                return failRestoreRun(
                    restore.id,
                    "NEW_DATABASE_NOT_DEPLOYED",
                    `The new database didn't deploy${deployment.errorMessage ? `: ${deployment.errorMessage}` : "."} Fix it on its Deployments, then restore into it.`,
                );
            if (Date.now() - restore.createdAt.getTime() > NEW_DATABASE_DEPLOY_WITHIN_MS)
                await failRestoreRun(
                    restore.id,
                    "NEW_DATABASE_NOT_DEPLOYED",
                    "The new database didn't deploy within an hour. Check its Deployments, then restore into it.",
                );
        });
    }

    /**
     * From here on the database is the restore's: it changes no further until the restore ends. It is taken under the
     * App's lock, as any restore takes its database, so no deployment, upgrade or deletion starts beside it.
     */
    private async begin(organizationId: string, restoreId: string, appId: string) {
        try {
            const taken = await appDeploymentService.withAppLock(appId, () =>
                dataAccess.client.$transaction(async (tx) => {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${appId}, 0))`;
                    await appDeploymentService.assertNotHeld(appId, tx);
                    const app = await tx.app.findFirst({
                        where: { id: appId, deletionStatus: null },
                        select: { id: true },
                    });
                    if (!app) return false;
                    await tx.appDeployment.updateMany({
                        where: { appId, status: { in: ["PENDING", "BUILDING"] } },
                        data: { status: "SUPERSEDED" },
                    });
                    await tx.restoreRun.update({
                        where: { id: restoreId, status: "PREPARING" },
                        data: { activeTargetKey: `database:${appId}` },
                    });
                    return true;
                }),
            );
            if (!taken)
                return failRestoreRun(
                    restoreId,
                    "NEW_DATABASE_DELETED",
                    "The new database was deleted before the restore started.",
                );
        } catch (error) {
            if ((error as { code?: string }).code === "P2002")
                return failRestoreRun(
                    restoreId,
                    "RESTORE_ALREADY_RUNNING",
                    "Another restore into the new database started first.",
                );
            if (error instanceof ServiceException)
                return failRestoreRun(
                    restoreId,
                    "NEW_DATABASE_BUSY",
                    `${error.message} The database the Backup came from was not changed. Restore into the new database again once that ended.`,
                );
            throw error;
        }
        restoreRunChanged(restoreId);
        await databaseRestoreService.startPrepared(organizationId, restoreId);
    }
}

const newDatabaseRestoreService = new NewDatabaseRestoreService();
export default newDatabaseRestoreService;

import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import alertService from "../alerts/alert.service";
import { ACTIVE_RESTORE_STATUSES } from "../backups/backup-artifact-fence.utils";
import backupExecutionService from "../backups/backup-execution.service";
import postgresWalStreamService from "../backups/postgres-wal-stream.service";
import volumeBackupService from "../backups/volume-backup.service";
import { signalCompute } from "../compute/security-policy.service";
import appDeploymentService from "../deployments/app-deployment.service";
import { liveChanges } from "../utils/live-changes.utils";
import appService from "./app.service";
import connectionPoolerService from "./connection-pooler.service";
import publicDatabaseService from "./public-database.service";

/** Then the deletion waits for a person to retry it. */
export const MAX_DELETION_ATTEMPTS = 5;

/** Each removes its own Replicas, Volumes and rows. */
const PREVIEW_DELETION_CONCURRENCY = 4;

const LAST_BACKUP_FAILED = "The Backup taken before deleting ";

/** Deleting without a last Backup gets past it. */
export function isLastBackupFailure(deletionError: string | null) {
    return !!deletionError?.startsWith(LAST_BACKUP_FAILED);
}

type DeleteOptions = {
    allowStackManaged?: boolean;
    /** Its data since the latest Backup is gone. */
    withoutLastBackup?: boolean;
};

const deletionResources = {
    name: true,
    environmentId: true,
    deletionRequestedAt: true,
    deletionSkipsLastBackup: true,
    publicDomain: true,
    environment: { select: { computeId: true } },
    project: { select: { organizationId: true } },
    appVolumes: { select: { id: true } },
    backupPolicies: {
        where: { kind: "POSTGRES_PHYSICAL", deletedAt: null },
        select: { id: true, kind: true },
    },
    _count: { select: { deployments: true } },
} satisfies Prisma.AppSelect;
type DeletionResources = Prisma.AppGetPayload<{ select: typeof deletionResources }>;

class AppDeletionService {
    async deleteById(appId: string, options: DeleteOptions = {}): Promise<void> {
        return appDeploymentService.withMutableApp(appId, () => this.deleteByIdUnlocked(appId, options));
    }

    private async deleteByIdUnlocked(appId: string, options: DeleteOptions): Promise<void> {
        const app = await dataAccess.client.app.findFirst({
            where: { id: appId },
            select: deletionResources,
        });
        if (!app) return;
        await this.assertNoRestoreFromBackups(appId);
        const sharedConsumers = await dataAccess.client.appVolume.findMany({
            where: { sharedVolumeId: { in: app.appVolumes.map(({ id }) => id) } },
            select: { app: { select: { name: true } } },
        });
        if (sharedConsumers.length > 0) {
            const names = Array.from(new Set(sharedConsumers.map(({ app: consumer }) => consumer.name))).join(", ");
            throw new ServiceException(
                `This App owns storage shared with ${names}. Detach or transfer those shared Volumes before deletion.`,
            );
        }
        if (!options.allowStackManaged) {
            const membership = await dataAccess.client.stackMember.findFirst({
                where: { appId, stack: { configurationMode: "FILE" } },
                select: { serviceName: true },
            });
            if (membership) {
                throw new ServiceException(
                    `fastploy.yaml declares ${membership.serviceName}. Remove it from the file, then delete it from the plan.`,
                );
            }
        }
        // Previews live only as long as the App they preview.
        const previews = await dataAccess.client.app.findMany({
            where: { previewSourceAppId: appId, deletionStatus: null },
            select: { id: true },
        });
        await mapConcurrent(previews, PREVIEW_DELETION_CONCURRENCY, (preview) => this.deleteById(preview.id));
        await dataAccess.client.app.update({
            where: { id: appId },
            data: {
                deletionStatus: "PENDING",
                deletionError: null,
                // A new request gets the reconciler's every try, whatever earlier ones used.
                deletionAttempts: 0,
                deletionRequestedAt: new Date(),
                deletionSkipsLastBackup: options.withoutLastBackup === true,
            },
        });
        // Its Alerts end with it: whoever heard of them hears they are resolved.
        await alertService.resolveForDeletedApp(appId);
        // Deleting means gone from the internet at once, though its last Backup still reads it from inside: the
        // Servers' next proxy document leaves out the App's domains, and its public database's port closes.
        if (app.publicDomain) await this.closePublicAccess(appId);
        await signalCompute(app.environment.computeId);
        await this.refreshPages(appId);
        await this.reconcile(appId);
    }

    /** Its rows take the routes with them in the end, so a failure here leaves the deletion to finish the job. */
    private async closePublicAccess(appId: string) {
        try {
            await publicDatabaseService.setPublicState(appId, false);
            await publicDatabaseService.apply(await appService.getExtendedForExecution(appId));
        } catch (error) {
            console.warn(`[Deletion] App ${appId} stays public until its deletion ends.`, error);
        }
    }

    async reconcile(appId: string): Promise<void> {
        return appDeploymentService.withMutableApp(appId, () => this.reconcileUnlocked(appId));
    }

    private async reconcileUnlocked(appId: string): Promise<void> {
        const claimed = await dataAccess.client.app.updateMany({
            where: { id: appId, deletionStatus: { in: ["PENDING", "FAILED"] } },
            data: {
                deletionStatus: "RUNNING",
                deletionError: null,
                deletionAttempts: { increment: 1 },
                deletionStartedAt: new Date(),
            },
        });
        if (claimed.count !== 1) return;
        try {
            const app = await dataAccess.client.app.findUnique({
                where: { id: appId },
                select: deletionResources,
            });
            if (!app) return;
            await this.assertNoRestoreFromBackups(appId);
            // An App never deployed has no data to keep, and its Backup could not reach it.
            const hasData = (app._count?.deployments ?? 0) > 0;
            if (hasData && !app.deletionSkipsLastBackup && (await this.takeLastBackups(appId, app))) {
                await this.waitForLastBackups(appId);
                return;
            }
            // A public database's proxy routes go with its rows: no Server's next proxy document names them.
            await connectionPoolerService.remove(appId, app.environmentId);
            // Its WAL streams stop with it; its slots go with its data.
            for (const policy of app.backupPolicies) await postgresWalStreamService.remove(policy.id);
            // Only after the last Backups ended: deleting the App's rows queues its Volumes' images for deletion.
            await appService.deleteById(appId);
        } catch (error) {
            // Only messages written for people reach them; the rest is for the server log.
            if (!(error instanceof ServiceException)) console.error(`App ${appId} deletion failed`, error);
            const message =
                error instanceof ServiceException
                    ? error.message
                    : "Fastploy could not finish removing this App. Retry deletion; if it keeps failing, check that its Server is connected.";
            await dataAccess.client.app.updateMany({
                where: { id: appId },
                data: { deletionStatus: "FAILED", deletionError: message.slice(0, 1000) },
            });
            await this.refreshPages(appId);
            throw new ServiceException(message);
        }
    }

    /** Deletion detaches the schedule a Restore from this App's Backups reads, so it waits for the Restore to end. */
    private async assertNoRestoreFromBackups(appId: string) {
        const active = await dataAccess.client.restoreRun.findFirst({
            where: { artifact: { run: { policy: { appId } } }, status: { in: ACTIVE_RESTORE_STATUSES } },
            select: { id: true },
        });
        if (active)
            throw new ServiceException(
                "A Restore from this App's Backups is still running. Delete the App once the Restore ends.",
            );
    }

    /**
     * A failed Backup stops the deletion; deleting again takes a new one. Apps without schedules rely on the typed-name
     * confirmation.
     */
    private async takeLastBackups(
        appId: string,
        { name, deletionRequestedAt: requestedAt, project: { organizationId } }: DeletionResources,
    ): Promise<boolean> {
        const schedules = await dataAccess.client.backupPolicy.findMany({
            where: {
                appId,
                deletedAt: null,
                enabled: true,
                // A Volume whose image was never made holds nothing to back up.
                OR: [
                    { kind: { not: "VOLUME" } },
                    { volume: { serverId: { not: null }, state: { in: ["READY", "RESIZING"] } } },
                ],
            },
            select: {
                id: true,
                kind: true,
                runs: {
                    where: { createdAt: { gte: requestedAt ?? new Date(0) }, trigger: { not: "VERIFICATION" } },
                    orderBy: { createdAt: "desc" },
                    take: 1,
                    select: { status: true },
                },
            },
        });
        const statuses = schedules.map(({ runs }) => runs[0]?.status);
        if (statuses.some((status) => status === "FAILED" || status === "CANCELLED"))
            throw new ServiceException(
                `${LAST_BACKUP_FAILED}${name} failed, so nothing of it was deleted. Delete it again to retry, or delete it without a last Backup.`,
            );
        await Promise.all(
            schedules
                .filter(({ runs }) => runs.length === 0)
                .map(({ id, kind }) => this.startLastBackup(organizationId, id, kind)),
        );
        return statuses.some((status) => status !== "COMPLETED");
    }

    private async startLastBackup(organizationId: string, policyId: string, kind: string) {
        if (kind === "VOLUME") await volumeBackupService.startFinal(organizationId, policyId);
        else await backupExecutionService.startSafety(organizationId, policyId);
    }

    /** The reconciler comes back each minute until the Backups end; waiting is not a failed try. */
    private async waitForLastBackups(appId: string) {
        await dataAccess.client.app.updateMany({
            where: { id: appId, deletionStatus: "RUNNING" },
            data: { deletionStatus: "PENDING", deletionAttempts: { decrement: 1 } },
        });
        await this.refreshPages(appId);
    }

    /** Pages read Apps and Projects from caches. */
    private async refreshPages(appId: string) {
        const app = await dataAccess.client.app.findUnique({
            where: { id: appId },
            select: { projectId: true, project: { select: { organizationId: true } } },
        });
        if (!app) return;
        liveChanges.publish({ topic: "app", id: appId, projectId: app.projectId });
        liveChanges.publish({ topic: "organization", id: app.project.organizationId, kind: "apps" });
    }
}

const appDeletionService = new AppDeletionService();
export default appDeletionService;

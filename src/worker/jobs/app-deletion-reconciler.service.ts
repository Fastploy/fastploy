import dataAccess from "@/server/adapters/db.client";
import appDeletionService, { MAX_DELETION_ATTEMPTS } from "@/server/apps/app-deletion.service";
import appLogsService from "@/server/apps/app-logs.service";
import volumeRemovalService from "@/server/apps/volume-removal.service";
import deploymentLogService from "@/server/deployments/deployment-logs.service";
import environmentService from "@/server/projects/environment.service";
import projectService from "@/server/projects/project.service";
import environmentPreviewService from "@/server/stacks/file/environment-preview.service";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import scheduleService from "./schedule.service";

const STALE_RUNNING_MS = 10 * 60 * 1000;
/** Each waits for its last Backups, then deletes its rows. */
const APP_CONCURRENCY = 4;

class AppDeletionReconcilerService {
    private active?: Promise<void>;
    private again = false;

    configure() {
        // A run past 30 minutes is stuck.
        scheduleService.scheduleJob("app-deletion-reconciler", "* * * * *", () => this.reconcile(), 30 * 60_000);
        // Asks GitHub about every open Environment Preview, so not every minute.
        scheduleService.scheduleJob("environment-previews", "*/15 * * * *", () =>
            environmentPreviewService.reconcile(),
        );
        void this.reconcile();
    }

    /**
     * A kick or tick during a run makes it go round once more, for Apps marked meanwhile, and waits for that run, so
     * the scheduler sees how long it takes.
     */
    reconcile(): Promise<void> {
        this.again = true;
        this.active ??= this.reconcileWhileMarked().finally(() => {
            this.active = undefined;
        });
        return this.active;
    }

    private async reconcileWhileMarked() {
        while (this.again) {
            this.again = false;
            await this.reconcileOnce();
        }
    }

    private async reconcileOnce() {
        try {
            const existingApps = await dataAccess.client.app.findMany({ select: { id: true } });
            const existingAppIds = new Set(existingApps.map(({ id }) => id));
            await Promise.all([
                appLogsService.deleteLogsForMissingApps(existingAppIds),
                deploymentLogService.deleteLogsForMissingApps(existingAppIds),
                deploymentLogService
                    .deleteLogsPastRetention()
                    .catch((error: unknown) => console.error("Expired Deployment logs were not deleted:", error)),
            ]);

            const staleBefore = new Date(Date.now() - STALE_RUNNING_MS);
            await dataAccess.client.app.updateMany({
                where: { deletionStatus: "RUNNING", deletionStartedAt: { lt: staleBefore } },
                data: { deletionStatus: "PENDING", deletionError: "Cleanup interrupted and will be retried." },
            });
            const apps = await dataAccess.client.app.findMany({
                where: {
                    deletionStatus: { in: ["PENDING", "FAILED"] },
                    deletionAttempts: { lt: MAX_DELETION_ATTEMPTS },
                },
                select: {
                    id: true,
                    projectId: true,
                    appVolumes: { where: { sharedVolumes: { some: {} } }, select: { id: true } },
                },
                orderBy: { deletionRequestedAt: "asc" },
            });
            const projects = Map.groupBy(apps, ({ projectId }) => projectId).values();
            await Promise.all(Array.from(projects, (projectApps) => this.deleteProjectApps(projectApps)));
            await volumeRemovalService.continueRemovals();
            await projectService.continueDeletions();
            await environmentService.continueDeletions();
        } catch (error) {
            console.error("App cleanup reconciliation failed:", error);
        }
    }

    /**
     * An App owning a Volume another App mounts goes after the rest: it refuses while they mount it. ponytail: one
     * level of sharing per run; an owner whose own consumer also owns a shared Volume waits for the next run.
     */
    private async deleteProjectApps(apps: { id: string; appVolumes: unknown[] }[]) {
        const owners = apps.filter(({ appVolumes }) => appVolumes.length > 0);
        await mapConcurrent(
            apps.filter(({ appVolumes }) => appVolumes.length === 0),
            APP_CONCURRENCY,
            ({ id }) => this.deleteApp(id),
        );
        await mapConcurrent(owners, APP_CONCURRENCY, ({ id }) => this.deleteApp(id));
    }

    /**
     * `reconcile` logs an unexpected error in full; what reaches here is written for people, such as a failed last
     * Backup, so one line says it.
     */
    private async deleteApp(appId: string) {
        try {
            await appDeletionService.reconcile(appId);
        } catch (error) {
            console.warn(`App ${appId} deletion will retry: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

const appDeletionReconcilerService = new AppDeletionReconcilerService();
export default appDeletionReconcilerService;

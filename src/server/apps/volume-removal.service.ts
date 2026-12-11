import type { Prisma } from "@prisma/client";
import type { VolumeRemoval } from "@/shared/contracts/app/app-storage";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { keptUntil, restorableSchedules } from "../backups/backup-policy.utils";
import { takeLastBackups } from "../backups/last-backup.utils";
import appDeploymentService from "../deployments/app-deployment.service";
import volumeService from "../runtime/volume.service";
import { liveChanges } from "../utils/live-changes.utils";
import appService from "./app.service";
import appSourceOwnershipService from "./app-source-ownership.service";

const CONCURRENCY = 4;
const MADE = ["READY", "RESIZING"];

const removedVolume = {
    id: true,
    appId: true,
    containerMountPath: true,
    serverId: true,
    state: true,
    sharedVolumeId: true,
    deletionRequestedAt: true,
    app: { select: { projectId: true, deletionStatus: true, project: { select: { organizationId: true } } } },
} satisfies Prisma.AppVolumeSelect;
type RemovedVolume = Prisma.AppVolumeGetPayload<{ select: typeof removedVolume }>;

/**
 * Deleting a Volume takes a last Backup first, as deleting its App does, and the Volume stays in use until that ended. A
 * failed one keeps the Volume and says why.
 */
class VolumeRemovalService {
    async plan(volumeId: string, now = new Date()): Promise<VolumeRemoval> {
        const volume = await dataAccess.client.appVolume.findUniqueOrThrow({
            where: { id: volumeId },
            select: removedVolume,
        });
        const [onSchedules, kept] = await Promise.all([
            dataAccess.client.backupPolicy.count({
                where: { AND: [await this.schedulesOf(volume)], enabled: true, deletedAt: null },
            }),
            dataAccess.client.backupPolicy.findMany({
                where: { volumeId, AND: [restorableSchedules(now)], runs: { some: KEPT_BACKUP } },
                select: { deletedAt: true, _count: { select: { runs: { where: KEPT_BACKUP } } } },
            }),
        ]);
        const takesLastBackup = hasData(volume) && onSchedules > 0;
        const until = kept.map(({ deletedAt }) => keptUntil(deletedAt ?? now).getTime());
        return {
            takesLastBackup,
            backups: kept.reduce((sum, { _count }) => sum + _count.runs, 0),
            keptUntil: new Date(Math.max(takesLastBackup ? keptUntil(now).getTime() : 0, now.getTime(), ...until)),
        };
    }

    /** True once the Volume is gone; false while it waits for its last Backup. */
    async remove(volumeId: string, { withoutLastBackup = false } = {}): Promise<boolean> {
        const { appId, sharedVolumeId } = await dataAccess.client.appVolume.findUniqueOrThrow({
            where: { id: volumeId },
            select: removedVolume,
        });
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, appId, ["appVolumes"]);
        return appDeploymentService.withMutableApp(appId, async () => {
            if (withoutLastBackup || sharedVolumeId) {
                await appService.deleteVolumeById(volumeId);
                return true;
            }
            if ((await dataAccess.client.appVolume.count({ where: { sharedVolumeId: volumeId } })) > 0)
                throw new ServiceException("Detach shared Volume consumers before deleting this Volume.");
            const volume = await dataAccess.client.appVolume.update({
                where: { id: volumeId },
                data: { deletionRequestedAt: new Date(), deletionError: null },
                select: removedVolume,
            });
            return this.advance(volume);
        });
    }

    /** Run by the App deletion reconciler: one whose App is held, such as by a restore, waits for a later minute. */
    async continueRemovals(): Promise<void> {
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { deletionRequestedAt: { not: null }, app: { deletionStatus: null } },
            select: { id: true, appId: true },
        });
        await mapConcurrent(volumes, CONCURRENCY, ({ id, appId }) =>
            appDeploymentService
                .withMutableApp(appId, async () => {
                    const volume = await dataAccess.client.appVolume.findUnique({
                        where: { id },
                        select: removedVolume,
                    });
                    if (volume?.deletionRequestedAt) await this.advance(volume);
                })
                .catch((error: unknown) => console.warn(`[Volumes] Volume ${id} is deleted later.`, error)),
        );
    }

    private async advance(volume: RemovedVolume): Promise<boolean> {
        const { id, deletionRequestedAt } = volume;
        try {
            if (hasData(volume) && deletionRequestedAt) {
                const schedules = await this.schedulesOf(volume);
                const { organizationId } = volume.app.project;
                const state = await takeLastBackups(organizationId, schedules, deletionRequestedAt);
                if (state === "FAILED") throw new ServiceException("Its last Backup failed.");
                if (state === "RUNNING") return false;
            }
            await appService.deleteVolumeById(id);
            return true;
        } catch (error) {
            if (!(error instanceof ServiceException)) console.error(`[Volumes] Deleting Volume ${id} failed.`, error);
            const reason = error instanceof ServiceException ? error.message : "Fastploy couldn't delete it.";
            await dataAccess.client.appVolume.updateMany({
                where: { id },
                data: { deletionRequestedAt: null, deletionError: `${reason} Its data was kept.` },
            });
            return false;
        } finally {
            liveChanges.publish({ topic: "app", id: volume.appId, projectId: volume.app.projectId });
        }
    }

    /** Its own, and those of the database whose data it holds. */
    private async schedulesOf({ id, appId }: RemovedVolume): Promise<Prisma.BackupPolicyWhereInput> {
        const data = await volumeService.dataVolumeOf(appId);
        return { OR: [{ volumeId: id }, ...(data?.id === id ? [{ appId, kind: { not: "VOLUME" } }] : [])] };
    }
}

const KEPT_BACKUP = {
    status: "COMPLETED",
    artifact: { is: { deletedAt: null, completedAt: { not: null } } },
} satisfies Prisma.BackupRunWhereInput;

const hasData = ({ serverId, state, sharedVolumeId }: RemovedVolume) =>
    !sharedVolumeId && serverId !== null && MADE.includes(state);

const volumeRemovalService = new VolumeRemovalService();
export default volumeRemovalService;

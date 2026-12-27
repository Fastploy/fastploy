import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import databaseSpaceService from "@/server/apps/database-space.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import { auditRestoreRequest } from "@/server/backups/restore-audit.utils";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import computeService from "@/server/compute/compute.service";
import { signalNodeWork } from "@/server/compute/node-work-signal.utils";
import usageSamplerService from "@/server/metrics/usage-sampler.service";
import downloadTicketService from "@/server/platform/download-ticket.service";
import volumeService from "@/server/runtime/volume.service";
import volumeArchiveService from "@/server/runtime/volume-archive.service";
import volumeMoveService from "@/server/runtime/volume-move.service";
import volumeRelocationService from "@/server/runtime/volume-relocation.service";
import volumeSnapshotService from "@/server/runtime/volume-snapshot.service";
import { appStorageContracts, type RestorePoint } from "@/shared/contracts/app/app-storage";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import type { AppVolumeEditModel } from "@/shared/model/volume-edit.model";

type VolumeEdit = AppVolumeEditModel & { id?: string | null };

async function ownVolume(appId: string, id: string | null | undefined) {
    if (!id) return undefined;
    const volume = await dataAccess.client.appVolume.findFirst({
        where: { id, appId },
        select: { sharedVolumeId: true },
    });
    if (!volume) throw new ApiNotFoundException();
    return volume;
}

async function assertOwnFileMount(appId: string, id: string | null | undefined) {
    if (!id) return;
    if (!(await dataAccess.client.appFileMount.findFirst({ where: { id, appId }, select: { id: true } })))
        throw new ApiNotFoundException();
}

async function saveSharedVolume(appId: string, environmentId: string, edit: VolumeEdit, sharedVolumeId: string) {
    const shared = await dataAccess.client.appVolume.findFirst({
        where: { id: sharedVolumeId },
        include: { app: { select: { environmentId: true } } },
    });
    if (!shared || shared.app.environmentId !== environmentId)
        throw new ServiceException("Attach a Volume from an App in this Environment.");
    if (shared.appId === appId) throw new ServiceException("Attach a Volume from another App.");
    if (!shared.shareWithOtherApps || !shared.sharedAccess)
        throw new ServiceException(
            "This Volume can't be attached. In its App's Storage tab, turn on \"Other Apps can attach\".",
        );
    await appService.saveVolume({
        appId,
        id: edit.id ?? undefined,
        containerMountPath: edit.containerMountPath,
        readOnly: edit.readOnly,
        size: shared.size,
        sharedAccess: true,
        shareWithOtherApps: false,
        sharedVolumeId: shared.id,
    });
}

const baseVolumeId = (row: { id: string; sharedVolumeId: string | null }) => row.sharedVolumeId ?? row.id;

export const appStorageRoutes = [
    bind(appStorageContracts.saveVolume, async ({ identity: { session }, resolved: { app }, body }) => {
        const existing = await ownVolume(app.id, body.id);
        const sharedVolumeId = existing?.sharedVolumeId ?? body.sharedVolumeId ?? undefined;
        // The edit model already limits the size to a whole number of MB between 1 MB and 1 PB.
        if (sharedVolumeId) await saveSharedVolume(app.id, app.environmentId, body, sharedVolumeId);
        else {
            await appService.saveVolume({
                ...body,
                appId: app.id,
                id: body.id ?? undefined,
                shareWithOtherApps: body.shareWithOtherApps ?? false,
                sharedVolumeId: null,
            });
            await backupPolicyService.backUpNewApps(session.organizationId, [app.id]);
        }
        return undefined;
    }),
    bind(appStorageContracts.deleteVolume, async ({ resolved: { row } }) => {
        await appService.deleteVolumeById(row.id);
        return { appId: row.appId, detached: !!row.sharedVolumeId };
    }),
    bind(appStorageContracts.getVolumeMoveOptions, ({ identity: { session }, resolved: { row } }) =>
        volumeMoveService.optionsFor(session.organizationId, baseVolumeId(row)),
    ),
    bind(appStorageContracts.moveVolume, async ({ identity: { session }, resolved: { row }, body }) => {
        const startsAt = body.startsAt ? new Date(body.startsAt) : null;
        await volumeMoveService.start(session.organizationId, baseVolumeId(row), body.serverId, startsAt);
        return { appId: row.appId };
    }),
    bind(appStorageContracts.cancelVolumeMove, async ({ identity: { session }, resolved: { row } }) => {
        await volumeMoveService.cancel(session.organizationId, baseVolumeId(row));
        return { appId: row.appId };
    }),
    bind(appStorageContracts.listRestorePoints, async ({ identity: { session }, resolved: { row } }) => {
        const snapshots = await volumeSnapshotService.listForVolume(session.organizationId, baseVolumeId(row));
        return snapshots.map((snapshot) => ({
            id: snapshot.id,
            kind: snapshot.kind as RestorePoint["kind"],
            label: snapshot.label,
            state: snapshot.state as RestorePoint["state"],
            sizeBytes: snapshot.sizeBytes === null ? null : Number(snapshot.sizeBytes),
            error: snapshot.error,
            createdAt: snapshot.createdAt,
        }));
    }),
    bind(appStorageContracts.createRestorePoint, async ({ resolved: { row }, body }) => {
        const snapshot = await volumeSnapshotService.take(dataAccess.client, baseVolumeId(row), "RESTORE_POINT", {
            label: body.label || undefined,
        });
        signalNodeWork(snapshot.serverId);
        return { id: snapshot.id };
    }),
    bind(appStorageContracts.deleteRestorePoint, async ({ identity: { session }, params: { snapshotId } }) => {
        await volumeSnapshotService.remove(session.organizationId, snapshotId);
        return undefined;
    }),
    bind(appStorageContracts.restoreRestorePoint, async ({ identity, params: { snapshotId }, resolved: { row } }) => {
        const { session } = identity;
        await auditRestoreRequest(
            session,
            { action: "backup.volume_restore.start", targetType: "VOLUME", targetId: row.volumeId },
            { snapshotId },
            () => volumeRestoreService.restoreSnapshot(session.organizationId, snapshotId),
        );
        return undefined;
    }),
    bind(appStorageContracts.downloadVolumeData, async ({ identity: { session }, resolved: { row } }) => ({
        ticket: downloadTicketService.issue(session.userId, await volumeArchiveService.prepareDownload(row.id)),
    })),
    bind(appStorageContracts.getServerLoss, ({ identity: { session }, resolved: { app } }) =>
        volumeRelocationService.optionsFor(session.organizationId, app.id),
    ),
    bind(appStorageContracts.restoreOnAnotherServer, async ({ identity: { session }, resolved: { app }, body }) => {
        const recovery = await auditRestoreRequest(
            session,
            { action: "backup.restore_elsewhere.start", targetType: "APP", targetId: app.id },
            { serverId: body.serverId ?? null },
            () =>
                volumeRelocationService.restore(session.organizationId, app.id, {
                    targetServerId: body.serverId ?? undefined,
                    requestedById: session.userId,
                }),
        );
        return { recoveryId: recovery.id };
    }),
    bind(appStorageContracts.listReturnedVolumes, ({ resolved: { app } }) =>
        volumeRelocationService.returnedOf(app.id),
    ),
    bind(appStorageContracts.downloadReturnedVolume, async ({ identity: { session }, resolved: { row } }) => ({
        ticket: downloadTicketService.issue(
            session.userId,
            await volumeArchiveService.prepareReturnedDownload(row.handle),
        ),
    })),
    bind(appStorageContracts.getPreparedDownload, ({ identity: { session }, query: { ticket } }) => {
        const fileName = downloadTicketService.verify(session.userId, ticket);
        if (!fileName) throw new ServiceException("This download expired. Prepare it again.");
        return volumeArchiveService.progress(fileName);
    }),
    // What each Volume's filesystem uses, as the App's usage shows it, while a running Replica mounts it.
    bind(appStorageContracts.getAppVolumeUsage, async ({ resolved: { app } }) => {
        const compute = await computeService.getComputeForEnvironment(app.environmentId);
        return volumeService.usageOfApp(app.id, await usageSamplerService.volumeUsed([compute.id]));
    }),
    bind(appStorageContracts.getDatabaseSpace, ({ resolved: { app } }) => databaseSpaceService.of(app.id)),
    bind(appStorageContracts.getShareableVolumes, ({ resolved: { app } }) =>
        appService.getShareableVolumesByEnvironmentId(app.environmentId, app.id),
    ),
    bind(appStorageContracts.saveFileMount, async ({ resolved: { app }, body }) => {
        await assertOwnFileMount(app.id, body.id);
        await appService.saveFileMount({ ...body, appId: app.id, id: body.id ?? undefined });
        return undefined;
    }),
    bind(appStorageContracts.deleteFileMount, async ({ resolved: { app }, query }) => {
        await assertOwnFileMount(app.id, query.fileMountId);
        await appService.deleteFileMountById(query.fileMountId);
        return undefined;
    }),
];

import * as z from "zod";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { fileMountEditZodModel } from "@/shared/model/file-mount-edit.model";
import { returnedVolumeZodModel, serverLossZodModel, volumeTargetZodModel } from "@/shared/model/server-loss.model";
import { appVolumeEditZodModel } from "@/shared/model/volume-edit.model";
import { appParams, readApp, writeApp } from "../app-resource";
import { projectsKey } from "./projects";

const volumeParams = z.object({ volumeId: z.string() });
const restorePointParams = z.object({ snapshotId: z.string() });
const writeRestorePoint = { kind: "resource", resource: "restorePoint", param: "snapshotId", level: "write" } as const;
const readReturnedVolume = { kind: "resource", resource: "returnedVolume", param: "handle", level: "read" } as const;
const readVolume = { kind: "resource", resource: "volume", param: "volumeId", level: "read" } as const;
const writeVolume = { kind: "resource", resource: "volume", param: "volumeId", level: "write" } as const;

/** How long a Server may take to send the files of a download. */
export const PREPARE_DOWNLOAD_MS = 60 * 60_000;
/** How long a prepared download is offered. */
export const DOWNLOAD_OFFER_MS = 5 * 60_000;
/** A ticket is issued when the preparation starts, and still resumes a transfer that breaks after the offer ended. */
export const DOWNLOAD_TICKET_MS = 2 * PREPARE_DOWNLOAD_MS;

const preparedDownloadZodModel = z.object({
    state: z.enum(["PREPARING", "READY", "FAILED"]),
    receivedBytes: z.number(),
    /** Why it failed, and what to do, in words for the person. */
    error: z.string().nullable(),
});
export type PreparedDownload = z.infer<typeof preparedDownloadZodModel>;

type Sent = { params?: Record<string, string> };

/** A snapshot someone took on its Server, or one a restore saved first. */
export const restorePointZodModel = z.object({
    id: z.string(),
    kind: z.enum(["RESTORE_POINT", "PRE_RESTORE", "PRE_UPGRADE"]),
    label: z.string().nullable(),
    state: z.enum(["PENDING", "READY", "FAILED"]),
    sizeBytes: z.number().nullable(),
    error: z.string().nullable(),
    createdAt: z.date(),
});
export type RestorePoint = z.infer<typeof restorePointZodModel>;

const volumeMoveZodModel = z.object({
    phase: z.enum(["SCHEDULED", "COPYING", "STOPPING", "FINISHING"]),
    live: z.boolean(),
    targetName: z.string(),
    startsAt: z.date().nullable(),
    /** Of the first pass; what changes meanwhile is copied again after it. */
    copiedBytes: z.number(),
    totalBytes: z.number(),
});
export type VolumeMove = z.infer<typeof volumeMoveZodModel>;

export const volumeMoveOptionsZodModel = z.object({
    /** Every Volume the Apps keep or attach, since an App runs where they are. */
    volumes: z.array(z.object({ id: z.string(), containerMountPath: z.string(), appName: z.string() })),
    apps: z.array(z.object({ id: z.string(), name: z.string() })),
    serverName: z.string().nullable(),
    /** Null when they can. */
    refusal: z.string().nullable(),
    /** Null when it can. */
    targets: z.array(volumeTargetZodModel),
    /** Whether its Apps keep running while it copies; a nearly full Server copies with them stopped. */
    live: z.boolean(),
    /** What the Volumes' files take, null before their Server reported it. */
    copyBytes: z.number().nullable(),
    /** The move under way, or the one that waits for its time. */
    move: volumeMoveZodModel.nullable(),
});
export type VolumeMoveOptions = z.infer<typeof volumeMoveOptionsZodModel>;

const restorePointsChanged = ({ params }: Sent) => [
    params?.volumeId ? ["app", "volumes", params.volumeId, "restore-points"] : ["app", "volumes"],
    ["app", "backups"],
];

const onRestorePoint = (action: string, summary: string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "restorePoint", id: input.params?.snapshotId ?? "" }),
    summary: () => summary,
});

const appChanged = ({ params }: Sent) => [["app", "apps", params?.appId], projectsKey()];
/** The answer names the App. */
const volumeAppChanged = (_input: Sent, output: unknown) => [
    ["app", "apps", (output as { appId?: string } | undefined)?.appId],
    projectsKey(),
];

const volumeMoveChanged = (input: Sent, output: unknown) => [
    ["app", "volumes", input.params?.volumeId, "move"],
    ["app", "computes"],
    ...volumeAppChanged(input, output),
];

const onVolume = (action: string, summary: string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "volume", id: input.params?.volumeId ?? "" }),
    summary: () => summary,
});

export const appStorageContracts = {
    saveVolume: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/volumes",
        summary: "Add a Volume to an App, attach another App's shared Volume, or change the one id names",
        params: appParams,
        body: appVolumeEditZodModel.safeExtend({ id: z.string().nullish() }),
        response: z.undefined(),
        access: writeApp,
        invalidates: appChanged,
    }),
    deleteVolume: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/volumes/:volumeId",
        summary: "Delete a Volume and its data on the next deploy, or detach a shared one",
        params: volumeParams,
        response: z.object({ appId: z.string(), detached: z.boolean() }),
        access: writeVolume,
        destructive: true,
        activity: onVolume("volume.delete", "Deleted or detached a Volume"),
        invalidates: volumeAppChanged,
    }),
    getVolumeMoveOptions: defineContract({
        surface: "app",
        method: "GET",
        path: "/volumes/:volumeId/move",
        summary: "What moving a Volume to another Server takes: the Volumes and Apps that go with it, and the Servers",
        params: volumeParams,
        response: volumeMoveOptionsZodModel,
        access: readVolume,
    }),
    moveVolume: defineContract({
        surface: "app",
        method: "POST",
        path: "/volumes/:volumeId/move",
        summary:
            "Move a Volume, with every Volume its Apps keep or attach, to another Server of its Compute, now or at a set time; the Apps run while it copies and stop for its end",
        params: volumeParams,
        body: z.object({ serverId: z.string().min(1), startsAt: z.iso.datetime({ offset: true }).nullish() }),
        response: z.object({ appId: z.string() }),
        access: writeVolume,
        activity: onVolume("volume.move", "Moved a Volume to another Server"),
        invalidates: volumeMoveChanged,
    }),
    cancelVolumeMove: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/volumes/:volumeId/move",
        summary: "Cancel a Volume's move, under way or at a set time; the Volume stays where it is",
        params: volumeParams,
        response: z.object({ appId: z.string() }),
        access: writeVolume,
        activity: onVolume("volume.move.cancel", "Cancelled a Volume's move to another Server"),
        invalidates: volumeMoveChanged,
    }),
    listRestorePoints: defineContract({
        surface: "app",
        method: "GET",
        path: "/volumes/:volumeId/restore-points",
        summary: "A Volume's restore points on its Server, newest first",
        params: volumeParams,
        response: z.array(restorePointZodModel),
        access: readVolume,
    }),
    createRestorePoint: defineContract({
        surface: "app",
        method: "POST",
        path: "/volumes/:volumeId/restore-points",
        summary: "Take a restore point: a snapshot of the Volume on its Server, as of now",
        params: volumeParams,
        body: z.object({ label: z.string().trim().max(80).nullish() }),
        response: z.object({ id: z.string() }),
        access: writeVolume,
        activity: onVolume("volume.restorePoint.create", "Took a restore point of a Volume"),
        invalidates: restorePointsChanged,
    }),
    deleteRestorePoint: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/restore-points/:snapshotId",
        summary: "Delete a restore point from the Volume's Server",
        params: restorePointParams,
        response: z.undefined(),
        access: writeRestorePoint,
        destructive: true,
        activity: onRestorePoint("volume.restorePoint.delete", "Deleted a restore point of a Volume"),
        invalidates: restorePointsChanged,
    }),
    restoreRestorePoint: defineContract({
        surface: "app",
        method: "POST",
        path: "/restore-points/:snapshotId/restore",
        summary: "Bring the Volume back to a restore point; the Volume is saved first, so the restore can be undone",
        params: restorePointParams,
        response: z.undefined(),
        access: writeRestorePoint,
        destructive: true,
        activity: onRestorePoint("volume.restorePoint.restore", "Restored a Volume to a restore point"),
        invalidates: restorePointsChanged,
    }),
    downloadVolumeData: defineContract({
        surface: "app",
        method: "POST",
        path: "/volumes/:volumeId/download",
        summary:
            "Start packing a Volume's files, and issue the ticket that follows it and that /api/volume-data-download takes to send them",
        params: volumeParams,
        response: z.object({ ticket: z.string() }),
        access: readVolume,
    }),
    getServerLoss: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/server-loss",
        summary:
            "What Restore on another Server would do for an App whose Server was lost: its Backups' time, the writes it cannot bring back, the Servers, and the restore under way",
        params: appParams,
        response: serverLossZodModel,
        access: readApp,
    }),
    restoreOnAnotherServer: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/server-loss/restore",
        summary:
            "Restore an App whose Server was lost on another Server from its latest Backups, with every App its Volumes go with; the copies on the lost Server are kept apart",
        params: appParams,
        body: z.object({ serverId: z.string().min(1).nullish() }),
        response: z.object({ recoveryId: z.string() }),
        access: writeApp,
        destructive: true,
        activity: {
            action: "app.restoreOnAnotherServer",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: () => "Restored an App on another Server after its Server was lost",
        },
        invalidates: (input: Sent) => [...appChanged(input), ["app", "backups"]],
    }),
    listReturnedVolumes: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/returned-volumes",
        summary: "The copies of an App's Volumes kept apart on a Server after they were restored on another one",
        params: appParams,
        response: z.array(returnedVolumeZodModel),
        access: readApp,
    }),
    downloadReturnedVolume: defineContract({
        surface: "app",
        method: "POST",
        path: "/returned-volumes/:handle/download",
        summary:
            "Start reading a copy kept apart after a restore on another Server, as its gzipped image, and issue the ticket that follows it and that /api/volume-data-download takes to send it",
        params: z.object({ handle: z.string() }),
        response: z.object({ ticket: z.string() }),
        access: readReturnedVolume,
    }),
    getPreparedDownload: defineContract({
        surface: "app",
        method: "GET",
        path: "/prepared-download",
        summary: "How far a download is that the same person asked for, by its ticket",
        query: z.object({ ticket: z.string() }),
        response: preparedDownloadZodModel,
        // As the download itself.
        access: { kind: "signedIn", withoutOrganization: true },
    }),
    getAppVolumeUsage: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/volumes/usage",
        summary: "How much of each of an App's Volumes is used, as its Compute reports it",
        params: appParams,
        response: z.array(z.object({ volumeId: z.string(), usedBytes: z.number() })),
        access: readApp,
    }),
    getDatabaseSpace: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/database-space",
        summary: "How much of a database's Volume is its data and how much its engine's own logs",
        params: appParams,
        /** Null for an App, an engine that keeps no such logs, and a database that does not answer. */
        response: z.object({ volumeId: z.string(), dataBytes: z.number(), logBytes: z.number() }).nullable(),
        access: readApp,
    }),
    getShareableVolumes: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/volumes/shareable",
        summary: "The Volumes other Apps of the Environment let this one attach",
        params: appParams,
        response: z.array(
            z.object({
                id: z.string(),
                containerMountPath: z.string(),
                size: z.number(),
                app: z.object({ name: z.string() }),
            }),
        ),
        access: readApp,
    }),
    saveFileMount: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/file-mounts",
        summary: "Add a file mount to an App, or change the one id names",
        params: appParams,
        body: fileMountEditZodModel.extend({ id: z.string().nullish() }),
        maxBodyBytes: 4 * 1024 * 1024,
        response: z.undefined(),
        access: writeApp,
        invalidates: appChanged,
    }),
    deleteFileMount: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId/file-mounts",
        summary: "Delete one of an App's file mounts on the next deploy",
        params: appParams,
        query: z.object({ fileMountId: z.string().min(1) }),
        response: z.undefined(),
        access: writeApp,
        destructive: true,
        activity: {
            action: "fileMount.delete",
            target: (input) => ({ type: "fileMount", id: String(input.query?.fileMountId ?? "") }),
            summary: () => "Deleted a file mount",
        },
        invalidates: appChanged,
    }),
};

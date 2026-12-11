import { randomUUID } from "node:crypto";
import type { Prisma, RestoreRun, Task } from "@prisma/client";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import appDeploymentService from "../deployments/app-deployment.service";
import rolloutService from "../runtime/rollout.service";
import { startAppsAgain } from "../runtime/start-apps-again.utils";
import taskService from "../runtime/task.service";
import volumeService from "../runtime/volume.service";
import { imageBytes, RESTORE_RESERVE, restoredMegabytes, SNAPSHOT_RESERVE } from "../runtime/volume.utils";
import volumeSnapshotService from "../runtime/volume-snapshot.service";
import { CryptoUtils } from "../utils/crypto.utils";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { lockArtifactForUse } from "./backup-artifact-fence.utils";
import { restoreRunChanged } from "./backup-live.utils";
import backupPolicyUtils, { restorableSchedules } from "./backup-policy.utils";
import backupStorageService from "./backup-storage.service";
import {
    RUNNER_DEADLINE_GRACE_MS,
    RUNNER_TIMEOUT_SECONDS,
    restoreTaskSource,
    runnerContainer,
    runnerOutcome,
    unstartableRunnerReason,
} from "./backup-task.utils";
import postgresPhysicalRestoreService, { type RecoveryMode } from "./postgres-physical-restore.service";
import { forgetEmptied, withRestoreLock } from "./restore-execution.utils";
import restoreRoomService from "./restore-room.service";
import { enlargedWords, noRoomToRestoreWords } from "./restore-room.utils";
import { VOLUME_TASK_PATH } from "./volume-backup.service";
import { startWalGeneration } from "./wal-generation.utils";

/** Where a restore to the latest data binds the copy saved once its database stopped, read-only. */
export const SAVED_VOLUME_TASK_PATH = "/fastploy/saved";
const MIB = 1024 * 1024;
/** Nothing was changed yet. */
const STEP_TIMEOUT_MS = 60 * 60_000;
const STOP_TIMEOUT_MS = 10 * 60_000;
const CONCURRENCY = 4;
/** Below where the Agent deletes restore points, and so past what those give back. */
const STOPPED_BELOW_FREE = 0.05;
const MADE = ["READY", "RESIZING"];
const NOTHING_CHANGED = "Nothing was changed.";
/** What a restore that waits for room waits to make. */
const IMAGE = "the restored Volume";
/** The runner's failures a restore explains; any other asks to try again. */
const RUNNER_FAILURES: Record<string, string> = {
    VOLUME_MANIFEST_MISMATCH: `The Backup's files don't match its manifest, so it was not restored. ${NOTHING_CHANGED}`,
    WAL_NOT_ARCHIVED: `The database's last WAL didn't reach its Backups within 10 minutes of it stopping, so it was not restored to its latest data. ${NOTHING_CHANGED} Check its continuous backups, or restore it to a specific time.`,
    DISK_FULL: `The restored data didn't fit in its Volume. ${NOTHING_CHANGED} Make the Volume larger, then restore again.`,
    WAL_ARCHIVE_HOLE: `WAL is missing from the database's archive before the point this restore needs, so it was not restored. ${NOTHING_CHANGED} Restore it to an earlier time, or from a newer Backup.`,
};

/** A recovery's restore saves nothing: once written it waits, RESTORED, for its recovery to swap its group. */
type Phase = "CREATING" | "RESTORING" | "CLONING" | "STOPPING" | "SAVING" | "RESTORED" | "SWAPPED";

/**
 * A restore to the latest data stops its database before it reads the WAL archive: the latest data is the database as
 * the restore stopped it, and its WAL stream archives every commit until then. The runner reads where it stopped from
 * the copy saved after the stop and waits for the archive to hold it. A recovery's database is on a lost Server, so
 * its latest data is the newest WAL in the archive.
 */
const stopsFirst = (restore: Pick<RestoreRun, "recoveryMode" | "recoveryId">) =>
    restore.recoveryMode === "LATEST" && !restore.recoveryId;

/** Its latest data is the database as the restore stopped it. */
async function restoredDataAt(tx: Prisma.TransactionClient, restore: RestoreRun): Promise<Date> {
    if (restore.recoveryMode === "LATEST") return new Date();
    if (restore.recoveryTargetTime) return restore.recoveryTargetTime;
    const { artifact, sourceSnapshot } = await tx.restoreRun.findUniqueOrThrow({
        where: { id: restore.id },
        select: { artifact: { select: { completedAt: true } }, sourceSnapshot: { select: { createdAt: true } } },
    });
    return artifact?.completedAt ?? sourceSnapshot?.createdAt ?? new Date();
}

export type RestoreImageWork =
    | { kind: "volume.create"; source: string; payload: { volume: string; sizeBytes: number } }
    | { kind: "volume.clone"; source: string; payload: { volume: string; snapshot: string; sizeBytes: number } };

type VolumeRestore = RestoreRun & { replacementHandle: string; targetVolumeId: string; volumePhase: Phase };
type RestoreSource =
    | { artifactId: string; recoveryMode?: RecoveryMode; recoveryTargetTime?: Date }
    | { sourceSnapshotId: string };

/**
 * Until the swap transaction nothing about the Volume changed, and a failure deletes the new image. Whatever can be
 * known to make a restore fail refuses it before the Volume's Apps stop. Once the new image is written, they stop
 * before the snapshot Undo restore brings back is taken, so every write they made is in that snapshot; they start
 * again once the restore ended, swapped or not.
 *
 * Each step follows the Agent's report that allows it, and the worker's minute job takes the steps whose signal was
 * lost. One step of a restore runs at a time, across the API and the worker, so none is taken twice.
 */
class VolumeRestoreService {
    private readonly turns = new KeyedQueue();

    async start(organizationId: string, artifactId: string, volumeId: string) {
        const artifact = await dataAccess.client.backupArtifact.findFirst({
            where: {
                id: artifactId,
                kind: "VOLUME",
                objectKey: { not: null },
                completedAt: { not: null },
                deletedAt: null,
                run: { organizationId, status: "COMPLETED", policy: restorableSchedules() },
            },
            select: {
                run: {
                    select: {
                        policy: {
                            select: {
                                storageConnection: {
                                    select: { name: true, managed: true, endpoint: true, roleArn: true },
                                },
                            },
                        },
                    },
                },
            },
        });
        if (!artifact) throw new ServiceException("This Backup is no longer available.");
        const target = await dataAccess.client.appVolume.findFirst({
            where: { id: volumeId, app: { project: { organizationId } } },
            select: { app: { select: { previewSourceAppId: true, environment: { select: { type: true } } } } },
        });
        if (!target) throw new ServiceException("Volume not found.");
        // The restore reads the schedule's storage from the target's Environment.
        backupPolicyUtils.assertMayHoldStorageKey(artifact.run.policy.storageConnection, target.app);
        return this.create(organizationId, volumeId, { artifactId });
    }

    async startPostgres(
        organizationId: string,
        artifactId: string,
        targetAppId: string,
        options: { mode?: RecoveryMode; targetTime?: Date } = {},
    ) {
        const plan = await postgresPhysicalRestoreService.plan(organizationId, artifactId, targetAppId, options);
        await postgresPhysicalRestoreService.assertArchiveReaches(organizationId, artifactId, plan);
        return this.create(
            organizationId,
            plan.volumeId,
            { artifactId, recoveryMode: plan.recoveryMode, recoveryTargetTime: plan.recoveryTargetTime },
            plan.environmentId,
        );
    }

    async restoreSnapshot(organizationId: string, snapshotId: string) {
        const snapshot = await dataAccess.client.volumeSnapshot.findFirst({
            where: {
                id: snapshotId,
                state: "READY",
                kind: { in: ["RESTORE_POINT", "PRE_RESTORE"] },
                volume: { app: { project: { organizationId } } },
            },
            select: { id: true, volumeId: true },
        });
        if (!snapshot?.volumeId) throw new ServiceException("This restore point is no longer available.");
        return this.create(organizationId, snapshot.volumeId, { sourceSnapshotId: snapshot.id });
    }

    async undo(organizationId: string, restoreId: string) {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { id: restoreId, organizationId, status: "COMPLETED", volumePhase: "SWAPPED" },
            select: { preRestoreSnapshot: { select: { id: true, state: true } } },
        });
        if (restore?.preRestoreSnapshot?.state !== "READY")
            throw new ServiceException("The copy saved before this restore is no longer kept, so it can't be undone.");
        return this.restoreSnapshot(organizationId, restore.preRestoreSnapshot.id);
    }

    private async create(organizationId: string, volumeId: string, source: RestoreSource, environmentId?: string) {
        const volume = await dataAccess.client.appVolume.findFirst({
            where: { id: volumeId, sharedVolumeId: null, app: { project: { organizationId } } },
            select: {
                id: true,
                appId: true,
                serverId: true,
                state: true,
                updatedAt: true,
                size: true,
                imageSize: true,
                app: { select: { environmentId: true, environment: { select: { computeId: true } } } },
                sharedVolumes: { select: { appId: true } },
            },
        });
        if (!volume) throw new ServiceException("Volume not found.");
        if (environmentId && volume.app.environmentId !== environmentId)
            throw new ServiceException("The database changed. Choose it again.");
        if (!volume.serverId || !MADE.includes(volume.state))
            throw new ServiceException("This Volume has not been made on a Server yet. Deploy its App first.");
        const imageSize = await this.roomFor(organizationId, volume.serverId, volume, source);
        const refusal = await volumeSnapshotService.saveRefusal(volumeId);
        if (refusal) throw new ServiceException(refusal);
        const appIds = [...new Set([volume.appId, ...volume.sharedVolumes.map(({ appId }) => appId)])].sort();
        const restore = await appDeploymentService.inTransactionHolding(appIds, async (tx) => {
            const unchanged = await tx.appVolume.count({
                where: { id: volumeId, updatedAt: volume.updatedAt, serverId: volume.serverId },
            });
            if (unchanged !== 1) throw new ServiceException("The Volume changed. Choose it again.");
            if ("artifactId" in source) await lockArtifactForUse(tx, source.artifactId);
            await tx.appDeployment.updateMany({
                where: { appId: { in: appIds }, status: { in: ["PENDING", "BUILDING"] } },
                data: { status: "SUPERSEDED" },
            });
            return tx.restoreRun.create({
                data: {
                    activeTargetKey: `volume:${volumeId}`,
                    organizationId,
                    computeId: volume.app.environment.computeId,
                    ...source,
                    targetEnvironmentId: volume.app.environmentId,
                    targetAppId: volume.appId,
                    targetVolumeId: volumeId,
                    status: "RUNNING",
                    startedAt: new Date(),
                    replacementHandle: randomUUID(),
                    imageSize,
                    volumePhase: "artifactId" in source ? "CREATING" : "CLONING",
                },
            });
        });
        restoreRunChanged(restore.id);
        signalNodeWork(volume.serverId);
        return restore;
    }

    /**
     * The new image's size in MB, once it is certain, before any App stops, that its Server has room for it and for
     * what the restore writes.
     */
    private async roomFor(
        organizationId: string,
        serverId: string,
        volume: { size: number; imageSize: number | null },
        source: RestoreSource,
    ) {
        const { imageSize, writtenBytes } =
            "artifactId" in source
                ? await restoreRoomService.ofBackup(organizationId, source, volume)
                : await restoreRoomService.ofSnapshot(source.sourceSnapshotId, volume);
        // One to the latest data saves the Volume before it writes, the others after.
        const reserve =
            "recoveryMode" in source && source.recoveryMode === "LATEST" ? RESTORE_RESERVE : SNAPSHOT_RESERVE;
        const short = await volumeService.restoreShortage(dataAccess.client, serverId, {
            imageBytes: imageBytes(imageSize),
            writtenBytes,
            reserve,
        });
        if (short) throw new ServiceException(noRoomToRestoreWords(short.server, { ...short, reserve }));
        return imageSize;
    }

    /** The Agent counts an image queued for deletion until it is gone, so while its room is needed they wait for it. */
    async workFor(serverId: string): Promise<RestoreImageWork[]> {
        const restores = await dataAccess.client.restoreRun.findMany({
            where: {
                status: "RUNNING",
                volumePhase: { in: ["CREATING", "CLONING"] },
                OR: [{ targetServerId: serverId }, { targetServerId: null, targetVolume: { serverId } }],
            },
            orderBy: { createdAt: "asc" },
            select: {
                id: true,
                errorMessage: true,
                replacementHandle: true,
                volumePhase: true,
                imageSize: true,
                targetVolume: { select: { size: true, imageSize: true } },
                sourceSnapshot: { select: { name: true } },
            },
        });
        const waiting = restores.map(({ id, errorMessage }) => ({
            wait: errorMessage,
            keep: (from: string | null, to: string | null) => this.keepWait(id, to, from),
        }));
        if (await volumeService.holdsBack(serverId, IMAGE, waiting)) return [];
        return restores.flatMap(
            ({ replacementHandle, volumePhase, imageSize, targetVolume, sourceSnapshot }): RestoreImageWork[] => {
                if (!replacementHandle || !targetVolume) return [];
                const sizeBytes = restoredMegabytes({ imageSize }, targetVolume) * MIB;
                if (volumePhase === "CREATING")
                    return [
                        {
                            kind: "volume.create",
                            source: `create:${replacementHandle}`,
                            payload: { volume: replacementHandle, sizeBytes },
                        },
                    ];
                if (!sourceSnapshot) return [];
                return [
                    {
                        kind: "volume.clone",
                        source: `clone:${replacementHandle}`,
                        payload: {
                            volume: replacementHandle,
                            snapshot: sourceSnapshot.name,
                            sizeBytes,
                        },
                    },
                ];
            },
        );
    }

    async recordImage(
        serverId: string,
        handle: string,
        kind: string,
        outcome: { state: string; error: string | null },
    ) {
        const restore = await dataAccess.client.restoreRun.findUnique({
            where: { replacementHandle: handle },
            select: {
                id: true,
                status: true,
                volumePhase: true,
                recoveryId: true,
                artifactId: true,
                recoveryMode: true,
            },
        });
        const phase = kind === "volume.create" ? "CREATING" : "CLONING";
        if (restore?.status !== "RUNNING" || restore.volumePhase !== phase) return;
        if (outcome.state !== "SUCCEEDED") {
            const keep = (wait: string) => this.keepWait(restore.id, wait);
            if (await volumeService.waitForDeletions(serverId, outcome.error, IMAGE, keep)) return;
            await this.fail(
                restore.id,
                "VOLUME_IMAGE_FAILED",
                `The Server couldn't make the restored Volume: ${outcome.error ?? "no reason given"}. ${NOTHING_CHANGED}`,
            );
            return;
        }
        if (phase === "CLONING" || stopsFirst(restore)) {
            if (await this.stopApps(restore.id, phase)) await this.reconcile(restore.id);
            return;
        }
        // A recovery's Volume without a Backup starts empty: its new image is all it needs.
        const next = restore.recoveryId && !restore.artifactId ? "RESTORED" : "RESTORING";
        await dataAccess.client.restoreRun.updateMany({
            where: { id: restore.id, status: "RUNNING", volumePhase: phase },
            data: { volumePhase: next, errorMessage: null },
        });
        restoreRunChanged(restore.id);
        await this.reconcile(restore.id);
    }

    /** Why it waits for its image, unless it no longer says `from`. */
    private async keepWait(restoreId: string, errorMessage: string | null, from?: string | null) {
        const { count } = await dataAccess.client.restoreRun.updateMany({
            where: {
                id: restoreId,
                status: "RUNNING",
                volumePhase: { in: ["CREATING", "CLONING"] },
                errorMessage: from,
            },
            data: { errorMessage },
        });
        if (count > 0) restoreRunChanged(restoreId);
    }

    async reconcileOpen(): Promise<void> {
        await this.reconcileAll({
            volumePhase: { not: null },
            OR: [{ status: "RUNNING" }, { appIds: { isEmpty: false }, appsStartedAt: null }],
        });
    }

    /** An Agent reported containers of these Apps stopped. */
    async appsStopped(appIds: string[]): Promise<void> {
        await this.reconcileAll({ status: "RUNNING", volumePhase: "STOPPING", appIds: { hasSome: appIds } });
    }

    /** An ended restore's Apps start once their Server's Agent is back; without a `serverId`, any Server's. */
    async serverConnected(serverId?: string): Promise<void> {
        await this.reconcileAll({
            status: { not: "RUNNING" },
            volumePhase: { not: null },
            appIds: { isEmpty: false },
            appsStartedAt: null,
            targetVolume: { serverId },
        });
    }

    private async reconcileAll(where: Prisma.RestoreRunWhereInput): Promise<void> {
        const restores = await dataAccess.client.restoreRun.findMany({ where, select: { id: true } });
        await mapConcurrent(restores, CONCURRENCY, ({ id }) =>
            this.reconcile(id).catch((error) =>
                console.error("[VolumeRestore] Reconciling a restore failed; it retries.", { restoreId: id, error }),
            ),
        );
    }

    reconcile(restoreId: string): Promise<void> {
        return this.turn(restoreId, () => this.reconcileNow(restoreId));
    }

    /** The queue keeps this process to one lock connection per restore. */
    private turn(restoreId: string, step: () => Promise<void>): Promise<void> {
        return this.turns.run(restoreId, () => withRestoreLock(restoreId, step));
    }

    private async reconcileNow(restoreId: string): Promise<void> {
        const found = await dataAccess.client.restoreRun.findUnique({ where: { id: restoreId } });
        if (!found?.replacementHandle || !found.targetVolumeId || !found.volumePhase) return;
        const restore = found as VolumeRestore;
        if (restore.status !== "RUNNING") return this.startApps(restore);
        // Its recovery swaps it with the rest of its group (volume-relocation.service.ts).
        if (restore.volumePhase === "RESTORED") return;
        if (restore.volumePhase === "RESTORING") return this.reconcileTask(restore);
        if (restore.volumePhase === "STOPPING") return this.reconcileStopping(restore);
        if (restore.volumePhase === "SAVING") return this.reconcileSaving(restore);
        if (restore.updatedAt.getTime() < Date.now() - STEP_TIMEOUT_MS)
            await this.fail(
                restore.id,
                "VOLUME_SERVER_UNANSWERED",
                `The Volume's Server didn't make the restored Volume within an hour. ${NOTHING_CHANGED} Check the Server, then try again.`,
            );
    }

    private async reconcileTask(restore: VolumeRestore) {
        const task = restore.taskId ? await dataAccess.client.task.findUnique({ where: { id: restore.taskId } }) : null;
        if (!task) {
            await this.startTask(restore).catch((error: unknown) =>
                this.fail(
                    restore.id,
                    "SCHEDULE_FAILED",
                    error instanceof ServiceException
                        ? `Couldn't start the restore: ${error.message} ${NOTHING_CHANGED}`
                        : `Couldn't start the restore on your Compute. ${NOTHING_CHANGED} Try again.`,
                ),
            );
            return;
        }
        if (!task.finishedAt) {
            if (task.createdAt.getTime() < Date.now() - RUNNER_TIMEOUT_SECONDS * 1_000 - RUNNER_DEADLINE_GRACE_MS) {
                await taskService.cancel(task.id);
                await this.fail(
                    restore.id,
                    "RUNNER_DEADLINE_EXCEEDED",
                    `The restore ran past its 24-hour limit. ${NOTHING_CHANGED}`,
                );
            }
            if (await volumeService.isBelowFree(task.serverId, STOPPED_BELOW_FREE)) {
                await taskService.cancel(task.id);
                await this.fail(
                    restore.id,
                    "SERVER_LOW_ON_SPACE",
                    `Fastploy stopped the restore because the Server's Volume space is almost full. ${NOTHING_CHANGED} Delete Volumes or restore points that Server no longer needs, then restore again.`,
                );
            }
            return;
        }
        await this.recordTaskEnd(restore, task);
    }

    /** The runner's credential only reads the schedule's Backups. */
    private async startTask(restore: VolumeRestore): Promise<Task> {
        const [artifact, volume] = await Promise.all([
            dataAccess.client.backupArtifact.findUniqueOrThrow({
                where: { id: restore.artifactId ?? "" },
                include: { run: { include: { policy: true } } },
            }),
            dataAccess.client.appVolume.findUniqueOrThrow({
                where: { id: restore.targetVolumeId },
                select: { appId: true, serverId: true },
            }),
        ]);
        if (!artifact.objectKey || !volume.serverId) throw new ServiceException("This Backup is no longer available.");
        const saved = await this.savedMount(restore);
        const spec = artifact.kind.startsWith("POSTGRES_PHYSICAL_")
            ? await postgresPhysicalRestoreService.taskSpec(restore, VOLUME_TASK_PATH, volume.appId, saved?.path)
            : await this.volumeSpec(restore, artifact, artifact.run.policy, volume.appId);
        const task = await taskService.startOwn({
            appId: volume.appId,
            source: restoreTaskSource(restore.id),
            timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
            placement: { serverId: restore.targetServerId ?? volume.serverId },
            needs: saved ? ["volume.snapshots"] : [],
            main: runnerContainer(spec, [
                { volume: restore.replacementHandle, path: VOLUME_TASK_PATH, readOnly: false, snapshot: null },
                ...(saved ? [saved] : []),
            ]),
            sidecars: [],
        });
        await dataAccess.client.restoreRun.updateMany({
            where: { id: restore.id, status: "RUNNING", volumePhase: "RESTORING" },
            data: { taskId: task.id },
        });
        restoreRunChanged(restore.id);
        return task;
    }

    /** The copy saved once the database stopped, which holds where it stopped. */
    private async savedMount(restore: VolumeRestore) {
        if (!stopsFirst(restore)) return undefined;
        const snapshot = await dataAccess.client.volumeSnapshot.findFirst({
            where: { id: restore.preRestoreSnapshotId ?? "", state: "READY" },
            select: { name: true, handle: true },
        });
        if (!snapshot) throw new ServiceException("The copy saved before this restore is no longer kept.");
        return { volume: snapshot.handle, path: SAVED_VOLUME_TASK_PATH, readOnly: true, snapshot: snapshot.name };
    }

    private async volumeSpec(
        restore: VolumeRestore,
        artifact: { id: string; objectKey: string | null },
        policy: Parameters<typeof backupStorageService.runCredentials>[0] & { encryptedRecoveryKey: string },
        appId: string,
    ) {
        return backupRunSpecModel.parse({
            version: 1,
            action: "RESTORE",
            engine: "VOLUME",
            organizationId: restore.organizationId,
            computeId: restore.computeId,
            environmentId: restore.targetEnvironmentId,
            policyId: policy.id,
            runId: restore.id,
            artifactId: artifact.id,
            objectKey: artifact.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            volume: { path: VOLUME_TASK_PATH },
            storage: await backupStorageService.runCredentials(policy, "RESTORE", restore.id, appId),
        });
    }

    /** Anything else fails it and deletes the new image. */
    private async recordTaskEnd(restore: VolumeRestore, task: Task) {
        const outcome = runnerOutcome(task);
        if (!outcome.completed) {
            const unstartable = unstartableRunnerReason(outcome);
            await this.fail(
                restore.id,
                outcome.errorCode,
                unstartable
                    ? `${unstartable} ${NOTHING_CHANGED}`
                    : (RUNNER_FAILURES[outcome.errorCode] ??
                          `The restore failed on your Compute. ${NOTHING_CHANGED} Try again.`),
            );
            return;
        }
        const { result } = outcome;
        const postgres = result.action === "PHYSICAL_RESTORE";
        if (
            result.runId !== restore.id ||
            result.artifactId !== restore.artifactId ||
            (postgres ? !result.recoveredLsn : result.action !== "RESTORE" || result.restoreVerified !== true)
        ) {
            await this.fail(
                restore.id,
                "RUNNER_RESULT_MISMATCH",
                `Fastploy couldn't confirm the restore finished. ${NOTHING_CHANGED}`,
            );
            return;
        }
        if (postgres)
            await dataAccess.client.restoreRun.updateMany({
                where: { id: restore.id, status: "RUNNING", volumePhase: "RESTORING" },
                data: {
                    recoveredLsn: result.recoveredLsn,
                    recoveredAt: result.recoveredAt ?? null,
                    completeUntil: result.completeUntil ?? null,
                    stoppedLsn: result.stoppedLsn ?? null,
                },
            });
        if (restore.recoveryId) {
            await dataAccess.client.restoreRun.updateMany({
                where: { id: restore.id, status: "RUNNING", volumePhase: "RESTORING" },
                data: { volumePhase: "RESTORED", durationMs: result.durationMs },
            });
            restoreRunChanged(restore.id);
            return;
        }
        // Its database stopped and was saved before the runner started.
        if (stopsFirst(restore)) return this.swap(restore, "RESTORING", result.durationMs);
        if (await this.stopApps(restore.id, "RESTORING", result.durationMs)) await this.reconcileNow(restore.id);
    }

    /**
     * Every App that mounts the Volume: its own and those it is attached to. None stops for a save its Server refuses,
     * as when the new image took the room it needs.
     */
    private async stopApps(restoreId: string, phase: Phase, durationMs?: number) {
        const { targetVolumeId, targetVolume } = await dataAccess.client.restoreRun.findUniqueOrThrow({
            where: { id: restoreId },
            select: {
                targetVolumeId: true,
                targetVolume: { select: { appId: true, sharedVolumes: { select: { appId: true } } } },
            },
        });
        const refusal = targetVolumeId && (await volumeSnapshotService.saveRefusal(targetVolumeId));
        if (refusal) {
            await this.fail(restoreId, "VOLUME_SNAPSHOT_FAILED", `${refusal} ${NOTHING_CHANGED}`);
            return false;
        }
        const appIds = targetVolume
            ? [...new Set([targetVolume.appId, ...targetVolume.sharedVolumes.map(({ appId }) => appId)])]
            : [];
        const stopping = await dataAccess.client.restoreRun.updateMany({
            where: { id: restoreId, status: "RUNNING", volumePhase: phase },
            data: { volumePhase: "STOPPING", appIds, durationMs, errorMessage: null },
        });
        if (stopping.count !== 1) return false;
        restoreRunChanged(restoreId);
        return true;
    }

    /** Again after a restart changes nothing. */
    private async reconcileStopping(restore: VolumeRestore) {
        for (const appId of restore.appIds) {
            const running = await dataAccess.client.replica.count({
                where: { appId, role: "APP", desiredState: { not: "STOP" } },
            });
            if (running > 0) await rolloutService.stopAll(appId);
        }
        if ((await rolloutService.runningContainers(restore.appIds)) > 0) {
            if (restore.updatedAt.getTime() < Date.now() - STOP_TIMEOUT_MS)
                await this.fail(
                    restore.id,
                    "APPS_DID_NOT_STOP",
                    `The Volume's Apps didn't stop within 10 minutes. ${NOTHING_CHANGED}`,
                );
            return;
        }
        await this.save(restore).catch((error: unknown) =>
            this.fail(
                restore.id,
                "VOLUME_SNAPSHOT_FAILED",
                error instanceof ServiceException
                    ? `${error.message} ${NOTHING_CHANGED}`
                    : `Saving the Volume before restoring failed. ${NOTHING_CHANGED}`,
            ),
        );
    }

    private async save(restore: VolumeRestore) {
        const serverId = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.restoreRun.updateMany({
                where: { id: restore.id, status: "RUNNING", volumePhase: "STOPPING" },
                data: { volumePhase: "SAVING" },
            });
            if (claimed.count !== 1) return undefined;
            const snapshot = await volumeSnapshotService.take(tx, restore.targetVolumeId, "PRE_RESTORE");
            await tx.restoreRun.update({ where: { id: restore.id }, data: { preRestoreSnapshotId: snapshot.id } });
            return snapshot.serverId;
        });
        if (!serverId) return;
        signalNodeWork(serverId);
        restoreRunChanged(restore.id);
    }

    private async reconcileSaving(restore: VolumeRestore) {
        const snapshot = await dataAccess.client.volumeSnapshot.findUnique({
            where: { id: restore.preRestoreSnapshotId ?? "" },
            select: { state: true },
        });
        if (snapshot?.state === "PENDING") return;
        if (snapshot?.state !== "READY") {
            await this.fail(
                restore.id,
                "VOLUME_SNAPSHOT_FAILED",
                `Saving the Volume before restoring failed. ${NOTHING_CHANGED}`,
            );
            return;
        }
        if (!stopsFirst(restore)) return this.swap(restore, "SAVING");
        const restoring = await dataAccess.client.restoreRun.updateMany({
            where: { id: restore.id, status: "RUNNING", volumePhase: "SAVING" },
            data: { volumePhase: "RESTORING" },
        });
        if (restoring.count !== 1) return;
        restoreRunChanged(restore.id);
        await this.reconcileNow(restore.id);
    }

    /** Its Apps stopped before the save, so no Replica mounts the old image and its deletion goes at once. */
    private async swap(restore: VolumeRestore, phase: "SAVING" | "RESTORING", durationMs?: number) {
        const finishedAt = new Date();
        const swapped = await dataAccess.client.$transaction(async (tx) => {
            const volume = await tx.appVolume.findUniqueOrThrow({
                where: { id: restore.targetVolumeId },
                select: {
                    handle: true,
                    serverId: true,
                    size: true,
                    imageSize: true,
                    appId: true,
                    containerMountPath: true,
                },
            });
            const claimed = await tx.restoreRun.updateMany({
                where: { id: restore.id, status: "RUNNING", volumePhase: phase },
                data: {
                    status: "COMPLETED",
                    volumePhase: "SWAPPED",
                    activeTargetKey: null,
                    durationMs,
                    finishedAt,
                    errorCode: null,
                    errorMessage: null,
                },
            });
            if (claimed.count !== 1 || !volume.serverId) return undefined;
            const replacedSize = Math.max(volume.size, volume.imageSize ?? 0);
            const imageSize = restoredMegabytes(restore, volume);
            await startWalGeneration(tx, volume.appId, finishedAt);
            await forgetEmptied(tx, volume.appId, await restoredDataAt(tx, restore));
            await tx.appVolume.update({
                where: { id: restore.targetVolumeId },
                data: { handle: restore.replacementHandle, state: "READY", stateError: null, imageSize },
            });
            await tx.volumeDeletion.create({
                data: {
                    handle: volume.handle,
                    serverId: volume.serverId,
                    sizeBytes: BigInt(imageBytes(replacedSize)),
                },
            });
            if (imageSize > replacedSize)
                await tx.appEvent.create({
                    data: {
                        appId: volume.appId,
                        serverId: volume.serverId,
                        reason: "VOLUME_ENLARGED",
                        message: enlargedWords(volume.containerMountPath, imageSize, replacedSize),
                        at: finishedAt,
                    },
                });
            return volume.serverId;
        });
        if (!swapped) return;
        restoreRunChanged(restore.id);
        signalNodeWork(swapped);
        await this.reconcileNow(restore.id);
    }

    /** Once the restore ended; the worker's tick tries again until the Volume's Server accepted every deploy. */
    private async startApps(restore: VolumeRestore) {
        if (restore.appIds.length === 0 || restore.appsStartedAt) return;
        const volume = await dataAccess.client.appVolume.findUnique({
            where: { id: restore.targetVolumeId },
            select: { serverId: true },
        });
        const since = restore.finishedAt ?? restore.updatedAt;
        if (!volume?.serverId || !(await startAppsAgain(volume.serverId, restore.appIds, "VolumeRestore", since)))
            return;
        await dataAccess.client.restoreRun.updateMany({
            where: { id: restore.id, appsStartedAt: null },
            data: { appsStartedAt: new Date() },
        });
    }

    async cancel(organizationId: string, restoreId: string) {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { id: restoreId, organizationId, status: "RUNNING", volumePhase: { not: null } },
            select: { taskId: true },
        });
        if (!restore) throw new ServiceException("This restore already ended.");
        await this.turn(restoreId, () =>
            this.fail(restoreId, "CANCELLED_BY_USER", `The restore was stopped. ${NOTHING_CHANGED}`, "CANCELLED"),
        );
        if (restore.taskId) await taskService.cancel(restore.taskId);
    }

    async abandon(restoreId: string, errorMessage: string) {
        const restore = await dataAccess.client.restoreRun.findUnique({
            where: { id: restoreId },
            select: { taskId: true },
        });
        await this.turn(restoreId, () => this.fail(restoreId, "RECOVERY_FAILED", errorMessage));
        if (restore?.taskId) await taskService.cancel(restore.taskId);
    }

    private async fail(restoreId: string, errorCode: string, errorMessage: string, status = "FAILED") {
        const failed = await dataAccess.client.$transaction(async (tx) => {
            const restore = await tx.restoreRun.findUnique({
                where: { id: restoreId },
                select: {
                    status: true,
                    replacementHandle: true,
                    imageSize: true,
                    targetServerId: true,
                    targetVolume: { select: { serverId: true, size: true, imageSize: true } },
                },
            });
            const claimed = await tx.restoreRun.updateMany({
                where: { id: restoreId, status: "RUNNING", volumePhase: { not: "SWAPPED" } },
                data: { status, activeTargetKey: null, finishedAt: new Date(), errorCode, errorMessage },
            });
            const serverId = restore?.targetServerId ?? restore?.targetVolume?.serverId;
            if (claimed.count !== 1 || !restore?.replacementHandle || !restore.targetVolume || !serverId)
                return undefined;
            const size = restoredMegabytes(restore, restore.targetVolume);
            await tx.volumeDeletion.create({
                data: { handle: restore.replacementHandle, serverId, sizeBytes: BigInt(imageBytes(size)) },
            });
            return serverId;
        });
        if (failed === undefined) return;
        restoreRunChanged(restoreId);
        signalNodeWork(failed);
        await this.reconcileNow(restoreId);
    }
}

const volumeRestoreService = new VolumeRestoreService();
export default volumeRestoreService;

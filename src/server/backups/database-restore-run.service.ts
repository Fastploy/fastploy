import type { Prisma, Task } from "@prisma/client";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils } from "../apps/app-template.utils";
import postgresExtensionService from "../apps/postgres-extension.service";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import taskService from "../runtime/task.service";
import volumeService from "../runtime/volume.service";
import { RESTORE_RESERVE } from "../runtime/volume.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { restoreRunChanged } from "./backup-live.utils";
import backupPolicyUtils from "./backup-policy.utils";
import { backupRunnerDatabase } from "./backup-runner-input.utils";
import backupStorageService from "./backup-storage.service";
import {
    BACKUP_UNREADABLE,
    databaseEmptiedBy,
    RUNNER_TIMEOUT_SECONDS,
    type RunnerOutcome,
    restoreTaskSource,
    runnerContainer,
    runnerOutcome,
    unstartableRunnerReason,
} from "./backup-task.utils";
import { failRestoreRun, withRestoreLock } from "./restore-execution.utils";
import { enlargedWords, grownBytes, tooLargeForVolumeWords } from "./restore-room.utils";
import { VOLUME_TASK_PATH } from "./volume-backup.service";

const MIB = 1024 ** 2;
/** How often one restore starts its runner: as its Volume grew, and for the saved copy. The last one takes any room. */
const LAST_ATTEMPT = 8;
const GROWN_WITHIN_MS = 60 * 60_000;
/** An empty database's saved copy waits longer for its Server than a restore that changed nothing yet. */
const STARTED_WITHIN_MS = 60 * 60_000;
const PUT_BACK_WITHIN_MS = 24 * 60 * 60_000;

const PUT_BACK = "Fastploy put back the data saved before the restore.";
const LARGER_VOLUME = " Make its Volume larger, then restore again.";
const PUTTING_BACK = "Fastploy is putting back the data saved before the restore…";
const NEW_DATABASE_LEFT =
    "The database the Backup came from was not changed. The new database may hold part of the Backup: restore into it again, or delete it.";

/** Why a restore failed, whatever became of the database. */
const REASONS: Record<string, string> = {
    CANCELLED_BY_USER: "The restore was stopped.",
    STORAGE_FAILED: BACKUP_UNREADABLE,
    RUNNER_INTERRUPTED: "The Server restarted or lost the restore while it ran.",
    DISK_FULL: "The database ran out of disk space during the restore.",
    DATABASE_COMMAND_FAILED: "The database didn't take the restore. Check that it is running, and its logs.",
};
const reasonOf = (errorCode: string | null) => REASONS[errorCode ?? ""] ?? "The restore failed on your Compute.";

const withPolicy = { include: { run: { include: { policy: true } } } } as const;
const running = {
    include: { artifact: withPolicy, preRestoreArtifact: withPolicy, targetVolume: true },
} satisfies Prisma.RestoreRunDefaultArgs;
type Restore = Prisma.RestoreRunGetPayload<typeof running>;
type Failure = Extract<RunnerOutcome, { completed: false }>;

/** Undo restore of a restore that left the database empty: it loads the saved copy and is itself the put-back. */
const isUndo = (restore: Pick<Restore, "artifactId" | "preRestoreArtifactId">) =>
    restore.artifactId === restore.preRestoreArtifactId;

/**
 * A database dump's restore once the database is saved. The runner empties nothing the database's Volume has no room to
 * fill again: it answers how much it lacks, and the Volume grows while the database runs. A restore that fails after
 * it emptied the database loads the saved copy before it ends.
 */
class DatabaseRestoreRunService {
    /** Starts the task of a restore that waits for one: its Volume grew, or the saved copy goes back. */
    async proceed(restoreId: string): Promise<void> {
        return withRestoreLock(restoreId, async () => {
            const restore = await dataAccess.client.restoreRun.findFirst({
                where: { id: restoreId, status: "RUNNING", taskId: null, volumePhase: null },
                ...running,
            });
            if (!restore) return;
            const waitedMs = Date.now() - restore.updatedAt.getTime();
            const { targetVolume } = restore;
            if (targetVolume && (targetVolume.imageSize ?? 0) < (restore.imageSize ?? 0)) {
                if (waitedMs > GROWN_WITHIN_MS)
                    await this.refuse(restore, "Its Server didn't make the database's Volume larger within an hour.");
                return;
            }
            try {
                await this.start(restore);
            } catch (error) {
                if (waitedMs < (restore.puttingBack ? PUT_BACK_WITHIN_MS : STARTED_WITHIN_MS)) throw error;
                await this.fail(restore, {
                    completed: false,
                    errorCode: "SCHEDULE_FAILED",
                    detail: error instanceof Error ? error.message : "",
                });
            }
        });
    }

    /**
     * The Backup's catalog extensions are mounted into the target first, so its data's extensions come back; the
     * runner's credential only reads the schedule's Backups. The task runs on the Server of the database's Volume,
     * whose room the runner reads.
     */
    async start(restore: Restore): Promise<void> {
        const { spec, targetApp, volume, extensions } = await this.prepare(restore);
        await postgresExtensionService.mountForRestore(targetApp.id, extensions);
        const task = await taskService.startOwn({
            appId: targetApp.id,
            source: restoreTaskSource(restore.id, restore.attempt),
            timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
            placement: volume ? { serverId: volume.serverId } : "APP",
            needs: [],
            main: runnerContainer(
                spec,
                volume ? [{ volume: volume.handle, path: VOLUME_TASK_PATH, readOnly: true, snapshot: null }] : [],
            ),
            sidecars: [],
        });
        const started = await dataAccess.client.restoreRun.updateMany({
            where: { id: restore.id, status: restore.status, taskId: null, attempt: restore.attempt },
            data: {
                status: "RUNNING",
                taskId: task.id,
                startedAt: restore.startedAt ?? new Date(),
                ...(restore.puttingBack ? {} : { errorMessage: null }),
            },
        });
        restoreRunChanged(restore.id);
        if (started.count !== 1) await taskService.cancel(task.id);
    }

    /** The saved Restore to start, with what its task reads. */
    async find(organizationId: string, restoreId: string, status: string): Promise<Restore | null> {
        return dataAccess.client.restoreRun.findFirst({
            where: { id: restoreId, organizationId, status, artifactId: { not: null } },
            ...running,
        });
    }

    private async prepare(restore: Restore) {
        const loaded = restore.puttingBack ? restore.preRestoreArtifact : restore.artifact;
        if (!restore.targetAppId || !loaded?.objectKey || !loaded.run.policy.databaseEngine)
            throw new ServiceException("Restore is not ready.");
        const targetApp = await appService.getExtendedForExecution(restore.targetAppId);
        if (targetApp.project.organizationId !== restore.organizationId)
            throw new ServiceException("Database not found.");
        const { policy } = loaded.run;
        const target = backupPolicyUtils.databaseSource(targetApp.appType, targetApp.containerImageSource);
        if (target.engine !== policy.databaseEngine) throw new ServiceException("Choose a database of the same type.");
        const found = await volumeService.dataVolumeOf(targetApp.id);
        const volume = found?.serverId ? { ...found, serverId: found.serverId } : null;
        const spec = backupRunSpecModel.parse({
            version: 1,
            action: "RESTORE",
            engine: target.engine,
            organizationId: restore.organizationId,
            computeId: targetApp.environment.computeId,
            environmentId: targetApp.environmentId,
            policyId: policy.id,
            runId: restore.id,
            artifactId: loaded.id,
            objectKey: loaded.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            database: {
                ...backupRunnerDatabase(
                    AppTemplateUtils.getDatabaseModelFromApp(targetApp),
                    target.version,
                    target.engine,
                ),
                sourceName: loaded.sourceDatabaseName ?? undefined,
            },
            ...(volume && {
                volume: { path: VOLUME_TASK_PATH },
                dump: {
                    dataBytes: Number(loaded.fileBytes ?? 0),
                    dumpBytes: dumpBytes(loaded),
                    ...(restore.puttingBack
                        ? { anyRoom: restore.attempt >= LAST_ATTEMPT }
                        : { savedDumpBytes: dumpBytes(restore.preRestoreArtifact) }),
                },
            }),
            storage: await backupStorageService.runCredentials(policy, "RESTORE", restore.id, targetApp.id),
        });
        return { spec, targetApp, volume, extensions: loaded.postgresExtensions };
    }

    /** What the end of a restore's task leaves to do; `proceed` starts what comes next. */
    async recordEnd(restoreId: string, task: Task): Promise<void> {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { id: restoreId, status: "RUNNING", taskId: task.id },
            ...running,
        });
        if (!restore) return;
        const outcome = runnerOutcome(task);
        if (!outcome.completed) return this.recordFailure(restore, task, outcome);
        const { result } = outcome;
        const loadedId = restore.puttingBack ? restore.preRestoreArtifactId : restore.artifactId;
        if (result.action !== "RESTORE" || result.runId !== restore.id || result.artifactId !== loadedId) {
            return failRestoreRun(
                restore.id,
                "RUNNER_RESULT_MISMATCH",
                "Fastploy couldn't confirm the restore finished.",
                { databaseEmptied: true },
            );
        }
        const end = { activeTargetKey: null, databaseEmptied: false, finishedAt: result.completedAt };
        if (restore.puttingBack && !isUndo(restore)) {
            const status = restore.errorCode === "CANCELLED_BY_USER" ? "CANCELLED" : "FAILED";
            await this.change(restore, {
                ...end,
                status,
                errorMessage: `${reasonOf(restore.errorCode)} ${PUT_BACK}${restore.errorCode === "DISK_FULL" ? LARGER_VOLUME : ""}`,
            });
            return;
        }
        await this.change(restore, {
            ...end,
            status: "COMPLETED",
            errorCode: null,
            errorMessage: null,
            durationMs: result.durationMs,
        });
        // The database is whole again, so no earlier restore of it is left to undo.
        await dataAccess.client.restoreRun.updateMany({
            where: { targetAppId: restore.targetAppId, databaseEmptied: true },
            data: { databaseEmptied: false },
        });
    }

    /** The saved copy loads whole however far a lost task came with it, so another one may start. */
    private async recordFailure(restore: Restore, task: Task, outcome: Failure): Promise<void> {
        if (outcome.shortBytes && (restore.puttingBack || outcome.errorCode === "VOLUME_TOO_SMALL"))
            return this.grow(restore, outcome.shortBytes);
        if (restore.puttingBack && task.lost && restore.attempt + 1 < LAST_ATTEMPT)
            return this.change(restore, { taskId: null, attempt: restore.attempt + 1 });
        // A new database holds nothing to put back.
        return databaseEmptiedBy(task) && !restore.puttingBack && !restore.intoNewDatabase
            ? this.putBack(restore, outcome.errorCode)
            : this.fail(restore, outcome);
    }

    /** The restore emptied the database and did not fill it again, so it loads the copy saved first. */
    async putBack(restore: Pick<Restore, "id" | "status" | "taskId" | "attempt">, errorCode: string): Promise<void> {
        await this.change(restore, {
            status: "RUNNING",
            puttingBack: true,
            databaseEmptied: true,
            taskId: null,
            attempt: restore.attempt + 1,
            errorCode,
            errorMessage: `${reasonOf(errorCode)} ${PUTTING_BACK}`,
        });
    }

    private async grow(restore: Restore, shortBytes: number): Promise<void> {
        const volume = restore.targetAppId ? await volumeService.dataVolumeOf(restore.targetAppId) : null;
        if (!volume?.serverId || restore.attempt + 1 >= LAST_ATTEMPT)
            return this.refuse(restore, "The restore needs more room than the database's Volume could be given.");
        const growth = grownBytes(shortBytes);
        const short = await volumeService.restoreShortage(dataAccess.client, volume.serverId, {
            imageBytes: growth,
            writtenBytes: growth,
            reserve: RESTORE_RESERVE,
        });
        const neededBytes = volume.imageBytes + growth;
        if (short) return this.refuse(restore, tooLargeForVolumeWords(neededBytes, volume.imageBytes, short));
        await this.change(restore, {
            taskId: null,
            attempt: restore.attempt + 1,
            imageSize: neededBytes / MIB,
            targetVolumeId: volume.id,
            ...(restore.puttingBack
                ? {}
                : { errorMessage: "Fastploy is making the database's Volume larger: the restore needs the room." }),
        });
        signalNodeWork(volume.serverId);
    }

    /** The Agent's answer to a Volume a restore grows; false for any other Volume. */
    async recordGrowth(
        serverId: string,
        { volume: handle, sizeBytes }: { volume: string; sizeBytes: number },
        outcome: { state: string; error: string | null },
    ): Promise<boolean> {
        const imageSize = Math.round(sizeBytes / MIB);
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: {
                status: "RUNNING",
                taskId: null,
                volumePhase: null,
                imageSize,
                targetVolume: { handle, serverId },
            },
            ...running,
        });
        const volume = restore?.targetVolume;
        if (!restore || !volume) return false;
        if (outcome.state !== "SUCCEEDED") {
            const error = outcome.error ?? "";
            const waits = await volumeService.waitForDeletions(serverId, error, "the database's Volume", (wait) =>
                this.change(restore, { attempt: restore.attempt + 1, errorMessage: wait }),
            );
            if (!waits) await this.refuse(restore, "Its Server couldn't make the database's Volume larger.");
        } else {
            const before = Math.max(volume.size, volume.imageSize ?? 0);
            await dataAccess.client.$transaction([
                dataAccess.client.appVolume.update({ where: { id: volume.id }, data: { imageSize } }),
                dataAccess.client.appEvent.create({
                    data: {
                        appId: volume.appId,
                        serverId,
                        reason: "VOLUME_ENLARGED",
                        message: enlargedWords(volume.containerMountPath, imageSize, before),
                        at: new Date(),
                    },
                }),
            ]);
        }
        await this.proceed(restore.id);
        return true;
    }

    /** Its Volume grows no further: the saved copy takes the room there is, and any other restore changed nothing. */
    private async refuse(restore: Restore, words: string): Promise<void> {
        if (restore.puttingBack && restore.attempt < LAST_ATTEMPT) {
            await this.change(restore, { taskId: null, attempt: LAST_ATTEMPT, imageSize: null });
            return;
        }
        if (restore.puttingBack) return this.fail(restore, { completed: false, errorCode: "DISK_FULL", detail: "" });
        await failRestoreRun(restore.id, "VOLUME_TOO_SMALL", `${words} Nothing was changed.`);
    }

    private async fail(restore: Restore, outcome: Failure): Promise<void> {
        if (!restore.puttingBack) {
            const reason = unstartableRunnerReason(outcome) ?? reasonOf(outcome.errorCode);
            const left = restore.intoNewDatabase ? NEW_DATABASE_LEFT : "Nothing was changed.";
            return failRestoreRun(restore.id, outcome.errorCode, `${reason} ${left}`);
        }
        const full = ["DISK_FULL", "VOLUME_TOO_SMALL"].includes(outcome.errorCode);
        const next = full
            ? "Its Volume is full and its Server has no room to make it larger. Delete Volumes or restore points on that Server, then undo the restore to bring back the saved copy."
            : "Undo the restore to bring back the saved copy.";
        await failRestoreRun(
            restore.id,
            "PUT_BACK_FAILED",
            `${isUndo(restore) ? "" : `${reasonOf(restore.errorCode)} `}Fastploy couldn't put back the data saved before the restore, so the database is empty or incomplete. ${next}`,
        );
    }

    /** Nothing when the restore moved on meanwhile. */
    private async change(
        restore: Pick<Restore, "id" | "status" | "taskId" | "attempt">,
        data: Prisma.RestoreRunUncheckedUpdateManyInput,
    ): Promise<void> {
        await dataAccess.client.restoreRun.updateMany({
            where: { id: restore.id, status: restore.status, taskId: restore.taskId, attempt: restore.attempt },
            data,
        });
        restoreRunChanged(restore.id);
    }
}

/** What the engine's tool reads, which the runner decrypts and decompresses. */
const dumpBytes = (artifact: { rawSizeBytes: bigint | null; sizeBytes: bigint | null } | null) =>
    Math.max(Number(artifact?.rawSizeBytes ?? 0), Number(artifact?.sizeBytes ?? 0), 1);

const databaseRestoreRunService = new DatabaseRestoreRunService();
export default databaseRestoreRunService;

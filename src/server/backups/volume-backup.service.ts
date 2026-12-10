import { randomUUID } from "node:crypto";
import type { Task } from "@prisma/client";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import runtimeClient from "../runtime/runtime-client";
import taskService from "../runtime/task.service";
import volumeSnapshotService from "../runtime/volume-snapshot.service";
import { CryptoUtils } from "../utils/crypto.utils";
import { backupRunChanged } from "./backup-live.utils";
import backupPolicyUtils from "./backup-policy.utils";
import backupStorageService from "./backup-storage.service";
import { backupTaskSource, RUNNER_TIMEOUT_SECONDS, runnerContainer, runnerImage } from "./backup-task.utils";

type Trigger = "MANUAL" | "SCHEDULED";

export const VOLUME_TASK_PATH = "/fastploy/volume";
const REDIS_SAVE_SECONDS = 600;
const SNAPSHOT_FAILED =
    "Fastploy couldn't take a snapshot of the Volume to back up. Check its Server, then back it up again.";

/** Waits until the background save finished, so the snapshot holds the data as of now and not as of its last save. */
const REDIS_SAVE = [
    "set -e",
    'cli() { if [ -n "$REDIS_PASSWORD" ]; then redis-cli --no-auth-warning -a "$REDIS_PASSWORD" "$@"; else redis-cli "$@"; fi; }',
    "cli BGSAVE SCHEDULE >/dev/null",
    "sleep 1",
    `i=0; while cli INFO persistence | grep -Eq '^(rdb_bgsave_in_progress:1|aof_rewrite_in_progress:1)'; do i=$((i+1)); [ $i -lt ${REDIS_SAVE_SECONDS} ] || exit 3; sleep 1; done`,
    "cli INFO persistence | grep -q '^rdb_last_bgsave_status:ok'",
].join("\n");

/** Like a database Backup, the run counts only once the control plane read the Backup back from its storage. */
class VolumeBackupService {
    async startManual(organizationId: string, policyId: string) {
        return this.start(organizationId, policyId, "MANUAL");
    }

    async startScheduled(organizationId: string, policyId: string, scheduleSlot: Date) {
        try {
            return await this.start(organizationId, policyId, "SCHEDULED", scheduleSlot);
        } catch (error) {
            if ((error as { code?: string }).code === "P2002") return undefined;
            throw error;
        }
    }

    /** Taken even when Fastploy Backups is full. */
    async startFinal(organizationId: string, policyId: string) {
        return this.start(organizationId, policyId, "MANUAL", undefined, false);
    }

    private async start(
        organizationId: string,
        policyId: string,
        trigger: Trigger,
        scheduleSlot?: Date,
        withinAllowance = true,
    ) {
        const policy = await this.getPolicy(organizationId, policyId);
        if (withinAllowance && policy.storageConnection.managed) {
            const { default: backupExecutionService } = await import("./backup-execution.service");
            await backupExecutionService.assertAllowance(organizationId, policy, trigger, scheduleSlot);
        }
        runnerImage();
        await this.saveRedis(policy.volume.appId, policy.volume.app.appType);
        const runId = randomUUID();
        const objectKey = backupPolicyUtils.objectKey(organizationId, policy.id, runId);
        const { run, serverId } = await dataAccess.client
            .$transaction(async (tx) => {
                const created = await tx.backupRun.create({
                    data: {
                        id: runId,
                        organizationId,
                        computeId: policy.computeId,
                        policyId: policy.id,
                        activeKey: policy.id,
                        trigger,
                        scheduleSlot,
                        status: "PENDING",
                        artifact: {
                            create: {
                                kind: "VOLUME",
                                objectKey,
                                metadataObjectKey: `${objectKey}.metadata.json`,
                                encryptionFormat: "FPBACK02",
                                codec: "ZSTD",
                            },
                        },
                    },
                });
                const snapshot = await volumeSnapshotService.take(tx, policy.volume.id, "BACKUP_SOURCE", {
                    backupRunId: runId,
                });
                return { run: created, serverId: snapshot.serverId };
            })
            .catch((error: unknown) => {
                if ((error as { code?: string }).code !== "P2002" || trigger === "SCHEDULED") throw error;
                throw new ServiceException("A Backup is already running for this schedule.");
            });
        signalNodeWork(serverId);
        backupRunChanged(run.id);
        return run;
    }

    /** A Redis that cannot write its data fails the Backup, which would otherwise hold its data as of its last save. */
    private async saveRedis(appId: string, appType: string) {
        if (appType !== "REDIS") return;
        const running = (await runtimeClient.liveReplicas(appId)).find(({ phase }) => phase === "RUNNING");
        if (!running) return;
        const saved = await runtimeClient.runInContainer(running, ["sh", "-c", REDIS_SAVE], REDIS_SAVE_SECONDS + 30);
        if (saved.failed)
            throw new ServiceException(
                "Redis couldn't write its data to disk, so nothing was backed up. Check its logs and free disk space, then back it up again.",
            );
    }

    /** False while the snapshot is still being taken or the run moved on. */
    async snapshotTaken(runId: string): Promise<boolean> {
        const run = await dataAccess.client.backupRun.findUnique({
            where: { id: runId },
            select: { status: true, taskId: true, volumeSnapshot: { select: { state: true, error: true } } },
        });
        if (run?.status !== "PENDING" || run.taskId || run.volumeSnapshot?.state === "PENDING") return false;
        if (run.volumeSnapshot?.state !== "READY") {
            await this.fail(runId, "VOLUME_SNAPSHOT_FAILED", SNAPSHOT_FAILED);
            return true;
        }
        try {
            await this.startAttempt(runId, 1);
        } catch (error) {
            await this.fail(
                runId,
                "SCHEDULE_FAILED",
                error instanceof ServiceException
                    ? error.message
                    : "Couldn't start the Backup on your Compute. Try again.",
            );
        }
        return true;
    }

    /** Its credential writes only this run's objects. */
    async startAttempt(runId: string, attempt: number): Promise<Task> {
        const run = await dataAccess.client.backupRun.findUniqueOrThrow({
            where: { id: runId },
            include: { artifact: true, volumeSnapshot: true },
        });
        const snapshot = run.volumeSnapshot;
        if (!run.artifact?.objectKey) throw new Error("Backup artifact was not created.");
        if (snapshot?.state !== "READY") throw new ServiceException(SNAPSHOT_FAILED);
        const policy = await this.getPolicy(run.organizationId, run.policyId);
        const spec = backupRunSpecModel.parse({
            version: 1,
            action: "BACKUP",
            engine: "VOLUME",
            organizationId: run.organizationId,
            computeId: policy.computeId,
            environmentId: policy.volume.app.environmentId,
            policyId: policy.id,
            runId: run.id,
            artifactId: run.artifact.id,
            objectKey: run.artifact.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            volume: { path: VOLUME_TASK_PATH },
            storage: await backupStorageService.runCredentials(policy, "BACKUP", run.id, policy.volume.appId),
        });
        const task = await taskService.startOwn({
            appId: policy.volume.appId,
            source: backupTaskSource(run.id, attempt),
            timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
            placement: { serverId: snapshot.serverId },
            needs: ["volume.snapshots"],
            main: runnerContainer(spec, [
                { volume: snapshot.handle, path: VOLUME_TASK_PATH, readOnly: true, snapshot: snapshot.name },
            ]),
            sidecars: [],
        });
        const started = await dataAccess.client.backupRun.updateMany({
            where: { id: run.id, status: { in: ["PENDING", "RUNNING"] } },
            data: { status: "RUNNING", startedAt: run.startedAt ?? new Date(), taskId: task.id, attemptCount: attempt },
        });
        backupRunChanged(run.id);
        if (started.count !== 1) {
            await taskService.cancel(task.id);
            throw new ServiceException("This Backup was stopped before it started.");
        }
        return task;
    }

    private async fail(runId: string, errorCode: string, errorMessage: string) {
        const failed = await dataAccess.client.backupRun.updateMany({
            where: { id: runId, status: { in: ["PENDING", "RUNNING"] } },
            data: { status: "FAILED", activeKey: null, finishedAt: new Date(), errorCode, errorMessage },
        });
        if (failed.count > 0) backupRunChanged(runId);
    }

    private async getPolicy(organizationId: string, policyId: string) {
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { id: policyId, organizationId, kind: "VOLUME", deletedAt: null },
            include: {
                volume: { include: { app: { select: { environmentId: true, appType: true } } } },
                storageConnection: { select: { managed: true } },
            },
        });
        if (!policy?.volume || policy.volume.sharedVolumeId) throw new ServiceException("Backup schedule not found.");
        if (!policy.enabled) throw new ServiceException("Turn this schedule on first.");
        return { ...policy, volume: policy.volume };
    }
}

const volumeBackupService = new VolumeBackupService();
export default volumeBackupService;

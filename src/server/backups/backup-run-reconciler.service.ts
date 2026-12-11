import type { BackupArtifact, BackupRun, Task } from "@prisma/client";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import taskService from "../runtime/task.service";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { backupRunChanged } from "./backup-live.utils";
import backupRetentionService from "./backup-retention.service";
import backupStorageService from "./backup-storage.service";
import {
    RUNNER_DEADLINE_GRACE_MS,
    RUNNER_TIMEOUT_SECONDS,
    type RunnerOutcome,
    type RunnerResult,
    runnerOutcome,
    unstartableRunnerReason,
} from "./backup-task.utils";

type ReconciledRun = BackupRun & {
    artifact: BackupArtifact | null;
    policy: {
        storageConnectionId: string;
        databaseEngine: string | null;
        verificationMode: string;
        maxAttempts: number;
    };
};

/** Longer than starting a run's task takes, which a run without one waits before it counts as stopped. */
const MISSING_RUNNER_GRACE_MS = 10 * 60_000;
const STUCK_AFTER_MS = 15 * 60_000;
const RUNNER_DEADLINE_MS = RUNNER_TIMEOUT_SECONDS * 1_000;
const CONCURRENCY = 4;
const FINAL_FAILURES = new Set([
    "RUNNER_IMAGE_UNAVAILABLE",
    "CANCELLED_BY_USER",
    "RUNNER_DEADLINE_EXCEEDED",
    "VOLUME_FILE_UNSUPPORTED",
    "DISK_FULL",
]);
const UNCONFIRMED = "Fastploy couldn't confirm the Backup finished. Run it again.";
const CLOSE_MESSAGES: Record<string, string> = {
    RUNNER_MISSING: "The Backup stopped before it finished. Run it again.",
    RUNNER_DEADLINE_EXCEEDED: "The Backup ran past its 24-hour limit and was stopped. Run it again.",
    RUNNER_INTERRUPTED:
        "The Server restarted or lost the Backup while it ran, so nothing was kept. Check the Server, then back it up again.",
    RUNNER_RESULT_UNREADABLE: UNCONFIRMED,
    RUNNER_RESULT_MISMATCH: UNCONFIRMED,
    DISK_FULL:
        "The disk filled up during the Backup, so nothing was kept. Make the database's Volume larger or free up disk space on its Server, then back it up again.",
};

export function failureMessage(errorCode: string, log: string) {
    if (CLOSE_MESSAGES[errorCode]) return CLOSE_MESSAGES[errorCode];
    if (errorCode === "DATABASE_COMMAND_FAILED")
        // The runner waits for the database first and says so when it never answered.
        return /was not ready before timeout/.test(log)
            ? "The database didn't answer, so nothing was backed up. Check that it is deployed and running, then back it up again."
            : "The database's backup command failed. Check the database's logs, then back it up again.";
    if (errorCode === "STORAGE_FAILED")
        return "The Backup couldn't be written to its storage. Check its storage connection, then back it up again.";
    if (errorCode === "VOLUME_FILE_UNSUPPORTED")
        return "The Volume holds a socket, pipe or device file, which a Volume Backup cannot keep. Remove it, then back the Volume up again.";
    if (errorCode === "VOLUME_READ_FAILED")
        return "A file of the Volume couldn't be read, so nothing was kept. Back it up again.";
    return "The Backup failed on your Compute. Back it up again.";
}

/** What says how much the Backup restores to. */
function restoredFiles(kind: string, result: RunnerResult) {
    const fileBytes = BigInt(result.restoredSizeBytes ?? 0);
    if (kind.startsWith("POSTGRES_PHYSICAL_")) return { fileBytes };
    // A database that did not answer its size has none recorded.
    if (kind !== "VOLUME") return { fileBytes: result.restoredSizeBytes === undefined ? null : fileBytes };
    return { fileCount: result.fileCount ?? 0, fileBytes, excessBytes: BigInt(result.excessBytes ?? 0) };
}

/**
 * A run is COMPLETED only when the runner said so and the control plane found the reported Backup in the storage with
 * its own key.
 */
class BackupRunReconcilerService {
    /** Only the worker reconciles, from a signal and from its minute tick. */
    private readonly turns = new KeyedQueue();

    async findStuckRuns(now = new Date()) {
        const before = (ms: number) => new Date(now.getTime() - ms - STUCK_AFTER_MS);
        return dataAccess.client.backupRun.findMany({
            where: {
                OR: [
                    { status: "PENDING", updatedAt: { lt: before(MISSING_RUNNER_GRACE_MS) } },
                    { status: "RUNNING", startedAt: { lt: before(RUNNER_DEADLINE_MS + RUNNER_DEADLINE_GRACE_MS) } },
                ],
            },
            select: { id: true, organizationId: true, computeId: true, policyId: true, status: true },
        });
    }

    async reconcileOpen(): Promise<void> {
        const runs = await dataAccess.client.backupRun.findMany({
            where: { status: { in: ["PENDING", "RUNNING"] } },
            select: { id: true },
        });
        await mapConcurrent(runs, CONCURRENCY, ({ id }) =>
            this.reconcile(id).catch((error) =>
                console.error("[BackupRun] Reconciling a Backup failed; it retries.", { runId: id, error }),
            ),
        );
    }

    reconcile(runId: string): Promise<void> {
        return this.turns.run(runId, () => this.reconcileNow(runId));
    }

    private async reconcileNow(runId: string): Promise<void> {
        const run = await dataAccess.client.backupRun.findUnique({
            where: { id: runId },
            include: {
                artifact: true,
                policy: {
                    select: {
                        storageConnectionId: true,
                        databaseEngine: true,
                        verificationMode: true,
                        maxAttempts: true,
                    },
                },
            },
        });
        if (!run) return;
        // Once its task ended, nothing writes there any more, so what it wrote goes.
        if (run.status === "CANCELLED" && run.taskId) {
            const ended = await dataAccess.client.task.findFirst({
                where: { id: run.taskId, finishedAt: { not: null } },
            });
            if (ended) await this.removeLeftovers(run);
            return;
        }
        if (!["PENDING", "RUNNING"].includes(run.status)) return;
        const task = run.taskId ? await dataAccess.client.task.findUnique({ where: { id: run.taskId } }) : null;
        if (!task) return this.reconcileWithoutTask(run);
        if (!task.finishedAt) {
            const overdue =
                (run.startedAt ?? run.createdAt).getTime() < Date.now() - RUNNER_DEADLINE_MS - RUNNER_DEADLINE_GRACE_MS;
            if (overdue && (await this.fail(run, "RUNNER_DEADLINE_EXCEEDED", CLOSE_MESSAGES.RUNNER_DEADLINE_EXCEEDED)))
                await taskService.cancel(task.id);
            return;
        }
        await this.recordEnd(run, task);
    }

    private async reconcileWithoutTask(run: ReconciledRun): Promise<void> {
        // A Volume Backup waits for its snapshot first; a snapshot's news it missed starts its task, or fails it, now.
        if (run.artifact?.kind === "VOLUME" && !run.taskId) {
            const { default: volumeBackupService } = await import("./volume-backup.service");
            if (await volumeBackupService.snapshotTaken(run.id)) return;
        }
        // Never made, as when the control plane stopped first, or pruned before it was read.
        if (run.updatedAt.getTime() < Date.now() - MISSING_RUNNER_GRACE_MS)
            await this.fail(run, "RUNNER_MISSING", CLOSE_MESSAGES.RUNNER_MISSING);
    }

    private async recordEnd(run: ReconciledRun, task: Task): Promise<void> {
        const outcome = runnerOutcome(task);
        if (outcome.completed) {
            const problem = await this.problemWith(run, outcome.result);
            if (!problem) return this.complete(run, task, outcome.result);
            console.error("[BackupRun] A Backup the runner reported is not as reported.", { runId: run.id, problem });
            return this.failAttempt(run, task, {
                completed: false,
                errorCode: "RUNNER_RESULT_MISMATCH",
                detail: problem,
            });
        }
        // A Backup someone stopped was recorded as cancelled when they did.
        if (outcome.errorCode === "CANCELLED_BY_USER") return;
        return this.failAttempt(run, task, outcome);
    }

    private async problemWith(run: ReconciledRun, result: RunnerResult): Promise<string | undefined> {
        const { artifact } = run;
        if (!artifact) return "The run has no artifact.";
        const physical = artifact.kind.startsWith("POSTGRES_PHYSICAL_");
        if (
            result.action !== (physical ? "PHYSICAL_BACKUP" : "BACKUP") ||
            result.runId !== run.id ||
            result.artifactId !== artifact.id ||
            result.objectKey !== artifact.objectKey ||
            !result.metadataObjectKey ||
            result.storedBytes === undefined ||
            !result.sha256
        )
            return "The runner's result names another Backup.";
        if (
            physical &&
            !(
                result.manifestObjectKey === `${artifact.objectKey}.pg-manifest` &&
                result.timelineId &&
                result.walStart &&
                result.walEnd
            )
        )
            return "The runner's result lacks the physical Backup's position.";
        return backupStorageService.unconfirmed(
            {
                id: run.policyId,
                organizationId: run.organizationId,
                storageConnectionId: run.policy.storageConnectionId,
            },
            {
                objectKey: result.objectKey,
                metadataObjectKey: result.metadataObjectKey,
                sha256: result.sha256,
                storedBytes: result.storedBytes,
            },
        );
    }

    private async complete(run: ReconciledRun, task: Task, result: RunnerResult): Promise<void> {
        const artifact = run.artifact as BackupArtifact;
        const completed = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.backupRun.updateMany({
                where: { id: run.id, status: { in: ["PENDING", "RUNNING"] }, taskId: task.id },
                data: {
                    errorCode: null,
                    errorMessage: null,
                    durationMs: result.durationMs,
                    finishedAt: result.completedAt,
                    status: "COMPLETED",
                    activeKey: null,
                },
            });
            if (claimed.count !== 1) return false;
            await tx.backupArtifact.update({
                where: { id: artifact.id },
                data: {
                    codec:
                        artifact.kind === "VOLUME" ||
                        artifact.kind.startsWith("POSTGRES_PHYSICAL_") ||
                        ["MYSQL", "MARIADB", "CLICKHOUSE"].includes(run.policy.databaseEngine ?? "")
                            ? "ZSTD"
                            : "NONE",
                    completedAt: result.completedAt,
                    metadataObjectKey: result.metadataObjectKey,
                    sha256: result.sha256,
                    sizeBytes: BigInt(result.storedBytes ?? 0),
                    rawSizeBytes: BigInt(result.rawBytes ?? 0),
                    timelineId: result.timelineId,
                    walStart: result.walStart,
                    walEnd: result.walEnd,
                    databaseExtensions: result.extensions ?? [],
                    ...restoredFiles(artifact.kind, result),
                },
            });
            return true;
        });
        if (!completed) return;
        backupRunChanged(run.id);
        const { default: databaseRestoreService } = await import("./database-restore.service");
        await databaseRestoreService
            .continueAfterSafetyBackup(run.id)
            .catch((error) => console.error("[DatabaseRestore] Failed to continue safe Restore.", error));
        await backupRetentionService
            .enforce(run.policyId)
            .catch((error) => console.error("[BackupRetention] Failed to enforce retention.", error));
        if (run.policy.verificationMode === "AFTER_BACKUP") {
            const { default: backupVerificationService } = await import("./backup-verification.service");
            await backupVerificationService
                .start(run.organizationId, artifact.id, { trigger: "AFTER_BACKUP" })
                .catch((error) => console.error("[BackupVerification] Failed to start verification.", error));
        }
    }

    private async failAttempt(run: ReconciledRun, task: Task, outcome: RunnerOutcome & { completed: false }) {
        if (run.taskId !== task.id) return;
        await this.removeLeftovers(run);
        if (!FINAL_FAILURES.has(outcome.errorCode) && run.attemptCount < run.policy.maxAttempts) {
            const { default: execution } =
                run.artifact?.kind === "VOLUME"
                    ? await import("./volume-backup.service")
                    : await import("./backup-execution.service");
            try {
                await execution.startAttempt(run.id, run.attemptCount + 1);
                return;
            } catch (error) {
                console.error("[BackupRun] The next attempt of a Backup could not start.", { runId: run.id, error });
            }
        }
        const message = unstartableRunnerReason(outcome) ?? failureMessage(outcome.errorCode, outcome.detail);
        await this.fail(run, outcome.errorCode, message, task.id);
    }

    /** So a partial dump is never kept or counted. */
    private async removeLeftovers(run: ReconciledRun): Promise<void> {
        await backupStorageService
            .removeRun(
                {
                    id: run.policyId,
                    organizationId: run.organizationId,
                    storageConnectionId: run.policy.storageConnectionId,
                },
                run.id,
            )
            .catch((error) =>
                console.error("[BackupRun] What a failed Backup wrote could not be deleted.", run.id, error),
            );
    }

    private async fail(run: ReconciledRun, errorCode: string, errorMessage: string, taskId = run.taskId) {
        const failed = await dataAccess.client.backupRun.updateMany({
            where: { id: run.id, status: { in: ["PENDING", "RUNNING"] }, taskId },
            data: { activeKey: null, errorCode, errorMessage, finishedAt: new Date(), status: "FAILED" },
        });
        if (failed.count !== 1) return false;
        backupRunChanged(run.id);
        const { default: databaseRestoreService } = await import("./database-restore.service");
        await databaseRestoreService
            .failAfterSafetyBackup(run.id)
            .catch((error) => console.error("[DatabaseRestore] Failed to close safe Restore.", error));
        return true;
    }
}

const backupRunReconcilerService = new BackupRunReconcilerService();
export default backupRunReconcilerService;

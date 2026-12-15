import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import dataAccess from "../adapters/db.client";
import taskService from "../runtime/task.service";
import volumeService from "../runtime/volume.service";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import backupRetentionService from "./backup-retention.service";
import {
    BACKUP_UNREADABLE,
    RUNNER_DEADLINE_GRACE_MS,
    RUNNER_TIMEOUT_SECONDS,
    type RunnerOutcome,
    type RunnerResult,
    runnerOutcome,
    unstartableRunnerReason,
} from "./backup-task.utils";
import backupVerificationService from "./backup-verification.service";
import backupVerificationLifecycleService from "./backup-verification-lifecycle.service";

type VerifiedResult = { tableCount?: number; restoredSizeBytes?: number };
type CompletingVerification = {
    id: string;
    artifactId: string;
    artifact: {
        kind: string | null;
        completedAt: Date | null;
        databaseExtensions: string[];
        fileCount: number | null;
        fileBytes: bigint | null;
        run: { policyId: string };
    };
};

/** As pg_restore reports them: `ERROR:  extension "vector" is not available`. */
function unavailableExtensions(output: string): string[] {
    const names = [...output.matchAll(/ERROR: +extension "([^"]+)" is not available/g)].map((match) => match[1]);
    return [...new Set(names)];
}

const MISSING_RUNNER_GRACE_MS = 10 * 60_000;
/** As a restore does. */
const IMAGE_TIMEOUT_MS = 60 * 60_000;
/** Where the Agent deletes restore points to keep its Volumes writable, so a Test restore goes first. */
const STOPPED_BELOW_FREE = 0.1;
const FAILURE_MESSAGES: Record<string, string> = {
    VOLUME_MANIFEST_MISMATCH: "The Backup's files don't match its manifest, so it would not restore.",
    STORAGE_FAILED: BACKUP_UNREADABLE,
    RUNNER_INTERRUPTED:
        "The Server restarted or lost the test restore while it ran, so this Backup wasn't tested. Fastploy found nothing wrong with the Backup. Test it again.",
    DISK_FULL:
        "The Server ran out of disk space during the test restore, so this Backup wasn't tested. Fastploy found nothing wrong with the Backup. Free up disk space on the Server, then test it again.",
    WAL_ARCHIVE_HOLE:
        "WAL is missing from this database's archive, so this Backup restores only up to the missing part. Take a new Backup: it restores to the latest data again.",
};

function failureMessage(outcome: Extract<RunnerOutcome, { completed: false }>): string {
    return unstartableRunnerReason(outcome) ?? FAILURE_MESSAGES[outcome.errorCode] ?? "The test restore failed.";
}

const CONCURRENCY = 4;

/**
 * One passes only when the runner restored this Backup, the restored database has every extension the backed-up one
 * had, and it did not shrink against the Test restore before it.
 */
class BackupVerificationReconcilerService {
    /** The worker's signal and its minute tick both reconcile. */
    private readonly turns = new KeyedQueue();

    async reconcileOpen(): Promise<void> {
        const verifications = await dataAccess.client.backupVerification.findMany({
            where: { status: { in: ["PENDING", "RUNNING"] } },
            select: { id: true },
        });
        await mapConcurrent(verifications, CONCURRENCY, ({ id }) =>
            this.reconcile(id).catch((error) =>
                console.error("[BackupVerification] Reconciling a test restore failed; it retries.", { id, error }),
            ),
        );
        await backupVerificationLifecycleService.releaseEnded();
    }

    reconcile(verificationId: string): Promise<void> {
        return this.turns.run(verificationId, async () => {
            const policyId = await this.reconcileNow(verificationId);
            await backupVerificationLifecycleService.release(verificationId);
            // A running Test restore keeps its Backup from the schedule's retention, so the Backups no longer kept go
            // once it ends.
            if (policyId)
                await backupRetentionService
                    .enforce(policyId)
                    .catch((error) => console.error("[BackupRetention] Failed to enforce retention.", error));
        });
    }

    private async reconcileNow(verificationId: string): Promise<string | undefined> {
        const verification = await dataAccess.client.backupVerification.findUnique({
            where: { id: verificationId },
            include: { artifact: { include: { run: true } } },
        });
        if (!verification || !["PENDING", "RUNNING"].includes(verification.status)) return undefined;
        const ended = verification.artifact.run.policyId;
        const task = verification.taskId
            ? await dataAccess.client.task.findUnique({ where: { id: verification.taskId } })
            : null;
        if (!task) return (await this.reconcileWithoutTask(verification)) ? ended : undefined;
        if (!task.finishedAt) return (await this.stopUnfit(verification, task)) ? ended : undefined;
        const outcome = runnerOutcome(task);
        if (outcome.completed) {
            await this.completeWith(verification, outcome.result);
            return ended;
        }
        if (outcome.errorCode === "CANCELLED_BY_USER") {
            await this.cancelled(verification.id);
            return ended;
        }
        const unavailable = unavailableExtensions(outcome.detail);
        if (unavailable.length > 0) await this.failMissing(verification.id, unavailable);
        else await this.fail(verification.id, outcome.errorCode, failureMessage(outcome));
        return ended;
    }

    /** A running Test restore ends when its Server runs out of room for it or it passed its time limit. */
    private async stopUnfit(
        verification: { id: string; startedAt: Date | null; createdAt: Date },
        task: { id: string; serverId: string },
    ): Promise<boolean> {
        const started = (verification.startedAt ?? verification.createdAt).getTime();
        if (await volumeService.isBelowFree(task.serverId, STOPPED_BELOW_FREE)) {
            await this.fail(
                verification.id,
                "SERVER_LOW_ON_SPACE",
                "Fastploy stopped the test restore because its Server has less than a tenth of its Volume space free. The Backup wasn't tested. Delete Volumes or restore points the Server no longer needs, then test it again.",
            );
        } else if (started < Date.now() - RUNNER_TIMEOUT_SECONDS * 1_000 - RUNNER_DEADLINE_GRACE_MS) {
            await this.fail(
                verification.id,
                "RUNNER_DEADLINE_EXCEEDED",
                "The test restore ran past its 24-hour limit.",
            );
        } else return false;
        await taskService.cancel(task.id);
        return true;
    }

    /** True once it failed. */
    private async reconcileWithoutTask(verification: {
        id: string;
        createdAt: Date;
        updatedAt: Date;
        taskId: string | null;
        serverId: string | null;
    }): Promise<boolean> {
        const waited = Date.now() - verification.updatedAt.getTime();
        if (verification.taskId) {
            if (waited <= MISSING_RUNNER_GRACE_MS) return false;
            await this.fail(verification.id, "RUNNER_MISSING", "The test restore stopped before it finished.");
            return true;
        }
        if (verification.serverId) {
            if (waited <= IMAGE_TIMEOUT_MS) return false;
            await this.fail(
                verification.id,
                "VOLUME_SERVER_UNANSWERED",
                "The Server didn't make a Volume to test the restore in within an hour. Check the Server, then try again.",
            );
            return true;
        }
        return (await backupVerificationService.place(verification.id)) !== undefined;
    }

    /**
     * Stopping it records the cancellation before its task ends, so one still open was stopped by something else, such
     * as its App's deletion. Closing it lets its throwaway Volume go.
     */
    private async cancelled(verificationId: string) {
        await dataAccess.client.backupVerification.updateMany({
            where: { id: verificationId, status: { in: ["PENDING", "RUNNING"] } },
            data: {
                activeKey: null,
                errorCode: "CANCELLED_BY_USER",
                errorMessage: "Cancelled.",
                finishedAt: new Date(),
                status: "CANCELLED",
            },
        });
    }

    private failMissing(verificationId: string, missing: string[]) {
        return this.fail(
            verificationId,
            "EXTENSIONS_MISSING",
            `The restored database lacks ${missing.length === 1 ? "an extension" : "extensions"} the backed-up one had: ${missing.join(", ")}.`,
        );
    }

    private async completeWith(verification: CompletingVerification, result: RunnerResult): Promise<void> {
        const valid =
            result.action === expectedAction(verification.artifact.kind) &&
            result.runId === verification.id &&
            result.artifactId === verification.artifactId &&
            result.restoreVerified === true;
        if (!valid) {
            await this.fail(
                verification.id,
                "RUNNER_RESULT_MISMATCH",
                "Fastploy couldn't confirm the test restore finished.",
            );
            return;
        }
        const missing = verification.artifact.databaseExtensions.filter(
            (name) => !(result.extensions ?? []).includes(name),
        );
        if (missing.length > 0) return this.failMissing(verification.id, missing);
        const volume = verification.artifact.kind === "VOLUME";
        const fileCount = volume ? (result.fileCount ?? 0) : undefined;
        const measured = {
            durationMs: result.durationMs,
            restoredSizeBytes: result.restoredSizeBytes === undefined ? undefined : BigInt(result.restoredSizeBytes),
            tableCount: result.tableCount,
            schemaCount: result.schemaCount,
            fileCount,
            reportJson: {
                restoredSizeBytes: result.restoredSizeBytes ?? null,
                schemaCount: result.schemaCount ?? null,
                tableCount: result.tableCount ?? null,
                fileCount: fileCount ?? null,
            },
        };
        const unlike = volume ? unlikeTheBackup(verification.artifact, result) : undefined;
        if (unlike) {
            await dataAccess.client.backupVerification.update({
                where: { id: verification.id },
                data: {
                    ...measured,
                    activeKey: null,
                    errorCode: "VOLUME_FILES_MISMATCH",
                    errorMessage: unlike,
                    finishedAt: result.completedAt,
                    status: "FAILED",
                },
            });
            return;
        }
        const shrank = this.shrinkage(result, await this.previousVerified(verification));
        if (shrank) {
            // No lastVerifiedAt, so retention keeps the older verified Backup.
            await dataAccess.client.backupVerification.update({
                where: { id: verification.id },
                data: {
                    ...measured,
                    activeKey: null,
                    errorCode: "SHRANK_SINCE_PREVIOUS",
                    errorMessage: shrank,
                    finishedAt: result.completedAt,
                    status: "FAILED",
                },
            });
            return;
        }
        await dataAccess.client.$transaction([
            dataAccess.client.backupVerification.update({
                where: { id: verification.id },
                data: {
                    ...measured,
                    activeKey: null,
                    errorCode: null,
                    errorMessage: null,
                    restoreVerified: true,
                    recoveredLsn: result.recoveredLsn,
                    recoveredAt: result.recoveredAt,
                    completeUntil: result.completeUntil,
                    finishedAt: result.completedAt,
                    status: "COMPLETED",
                },
            }),
            dataAccess.client.backupArtifact.update({
                where: { id: verification.artifactId },
                data: { lastVerifiedAt: result.completedAt },
            }),
        ]);
    }

    /**
     * Comparing with one that failed only for shrinking means an intended drop fails one Test restore, which alerts,
     * and the next compares with the smaller size and passes. A restore replaces the data on purpose, so only Backups
     * taken since the latest one count.
     */
    private async previousVerified(verification: CompletingVerification) {
        const completedAt = verification.artifact.completedAt;
        if (!completedAt) return null;
        const policyId = verification.artifact.run.policyId;
        const restoredAt = await this.lastRestoreBefore(policyId, completedAt);
        return dataAccess.client.backupVerification.findFirst({
            where: {
                OR: [{ status: "COMPLETED", restoreVerified: true }, { errorCode: "SHRANK_SINCE_PREVIOUS" }],
                artifact: { completedAt: { lt: completedAt, gt: restoredAt }, run: { policyId } },
            },
            orderBy: [{ artifact: { completedAt: "desc" } }, { finishedAt: "desc" }],
            select: { tableCount: true, restoredSizeBytes: true },
        });
    }

    /** When the latest restore into the schedule's database or Volume finished before `before`, if one did. */
    private async lastRestoreBefore(policyId: string, before: Date): Promise<Date | undefined> {
        const policy = await dataAccess.client.backupPolicy.findUnique({
            where: { id: policyId },
            select: { appId: true, volumeId: true },
        });
        const targets = [
            ...(policy?.appId ? [{ targetAppId: policy.appId }] : []),
            ...(policy?.volumeId ? [{ targetVolumeId: policy.volumeId }] : []),
        ];
        if (targets.length === 0) return undefined;
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { status: "COMPLETED", finishedAt: { lt: before }, OR: targets },
            orderBy: { finishedAt: "desc" },
            select: { finishedAt: true },
        });
        return restore?.finishedAt ?? undefined;
    }

    /** Fewer tables, or under half the data of the one before. */
    private shrinkage(
        current: VerifiedResult,
        previous: { tableCount: number | null; restoredSizeBytes: bigint | null } | null,
    ): string | undefined {
        if (!previous) return undefined;
        if (
            current.tableCount !== undefined &&
            previous.tableCount !== null &&
            current.tableCount < previous.tableCount
        )
            return `This Backup has ${current.tableCount} ${tables(current.tableCount)}; the one before it had ${previous.tableCount}.`;
        const before = previous.restoredSizeBytes === null ? undefined : Number(previous.restoredSizeBytes);
        if (current.restoredSizeBytes !== undefined && before !== undefined && current.restoredSizeBytes < before / 2)
            return `This Backup restores ${size(current.restoredSizeBytes)} of data; the one before it restored ${size(before)}.`;
        return undefined;
    }

    private async fail(id: string, errorCode: string, errorMessage: string): Promise<void> {
        await backupVerificationLifecycleService.fail(id, errorCode, errorMessage);
    }
}

function expectedAction(kind: string | null) {
    if (kind?.startsWith("POSTGRES_PHYSICAL_")) return "PHYSICAL_RESTORE";
    return kind === "VOLUME" ? "RESTORE" : "VERIFY";
}

/** Backups from before the file counts were recorded are not compared. */
function unlikeTheBackup(
    artifact: { fileCount: number | null; fileBytes: bigint | null },
    result: { fileCount?: number; restoredSizeBytes?: number },
): string | undefined {
    if (artifact.fileCount === null || artifact.fileBytes === null) return undefined;
    const restored = { files: result.fileCount ?? 0, bytes: result.restoredSizeBytes ?? 0 };
    if (restored.files === artifact.fileCount && restored.bytes === Number(artifact.fileBytes)) return undefined;
    return `The test restore wrote ${files(restored.files)} (${size(restored.bytes)}); the Backup listed ${files(artifact.fileCount)} (${size(Number(artifact.fileBytes))}).`;
}

const tables = (count: number) => (count === 1 ? "table" : "tables");
const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
const size = (bytes: number) => SizeConverter.convertBytesToReadableSize(bytes);

const backupVerificationReconcilerService = new BackupVerificationReconcilerService();
export default backupVerificationReconcilerService;

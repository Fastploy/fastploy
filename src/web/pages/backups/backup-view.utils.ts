import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";

export type BackupRunRow = BackupPolicyRow["runs"][number];

const ACTIVE_STATUSES = new Set(["PREPARING", "PENDING", "RUNNING", "FINALIZING", "CANCELLING"]);
export const isActiveStatus = (status: string) => ACTIVE_STATUSES.has(status);

export function retentionLabel(policy: BackupPolicyRow): string {
    if (policy.retentionMode === "TIME") return `Keeps ${policy.retentionDays ?? 0} days`;
    if (policy.retentionMode === "GFS") {
        const kept = [
            [policy.keepHourly, "hourly"],
            [policy.keepDaily, "daily"],
            [policy.keepWeekly, "weekly"],
            [policy.keepMonthly, "monthly"],
            [policy.keepYearly, "yearly"],
        ]
            .filter(([count]) => Number(count) > 0)
            .map(([count, unit]) => `${count} ${unit}`);
        return `Keeps ${kept.join(", ")}`;
    }
    const count = policy.retentionCount ?? 1;
    return `Keeps ${count} ${count === 1 ? "Backup" : "Backups"}`;
}

/** A restore first backs up what it replaces; that copy is a Backup like any other. */
export function isSafetyBackup(policy: BackupPolicyRow, run: BackupRunRow): boolean {
    const artifactId = run.artifact?.id;
    return Boolean(
        artifactId &&
            policy.runs.some((other) =>
                other.artifact?.restores.some((restore) => restore.preRestoreArtifactId === artifactId),
            ),
    );
}

/**
 * Why a restore or Test restore of the Backup under way waits, such as for its Server to delete Volumes: the first line
 * of its message, the Agent's own words being on the next.
 */
export function recoveryPointWait(run: BackupRunRow): string | undefined {
    const restores = run.artifact?.restores.filter((item) => isActiveStatus(item.status)) ?? [];
    const tests = run.artifact?.verifications.filter((item) => isQueuedOrRunning(item.status)) ?? [];
    return [...restores, ...tests].map((item) => item.errorMessage?.split("\n")[0]).find(Boolean);
}

/** The newest Test restore of a Backup that finished, passed or failed. */
export const latestTest = (run: BackupRunRow) =>
    run.artifact?.verifications.find((item) => ["COMPLETED", "FAILED"].includes(item.status));

/** Size and latest Test restore of a Backup, as the short facts under its time. Untested says nothing. */
export function recoveryPointFacts(run: BackupRunRow): string[] {
    const facts: string[] = [];
    const size = run.artifact?.sizeBytes;
    if (size) facts.push(SizeConverter.convertBytesToReadableSize(Number(size)));
    const test = latestTest(run);
    if (test?.status === "COMPLETED" && test.restoreVerified) {
        const counted = testedCount(test);
        facts.push(counted ? `Test passed · ${counted}` : "Test passed");
    } else if (test) {
        facts.push("Test failed");
    }
    return facts;
}

/** What a passed Test restore counted: a database's tables, or a Volume's files. */
function testedCount({ tableCount, fileCount }: { tableCount?: number; fileCount?: number }) {
    if (tableCount !== undefined) return `${tableCount} ${tableCount === 1 ? "table" : "tables"}`;
    if (fileCount !== undefined) return `${fileCount} ${fileCount === 1 ? "file" : "files"}`;
    return undefined;
}

export const isDatabasePolicy = (policy: Pick<BackupPolicyRow, "kind">) =>
    ["DATABASE_LOGICAL", "POSTGRES_PHYSICAL"].includes(policy.kind);

/** Schedules whose latest Backup failed: the ones someone should look at. */
export function schedulesNeedingAttention(rows: BackupPolicyRow[]) {
    return rows.filter((policy) => !policy.keptUntil && policy.runs[0]?.status === "FAILED");
}

const QUEUED_OR_RUNNING = new Set(["PENDING", "RUNNING"]);
export const isQueuedOrRunning = (status: string) => QUEUED_OR_RUNNING.has(status);

/** What a completed Backup offers right now: what is running, what can be cancelled, and what is blocked. */
export function recoveryPointActions(
    policy: BackupPolicyRow,
    artifact: NonNullable<BackupRunRow["artifact"]>,
    busy: boolean,
) {
    const activeVerification = artifact.verifications.find((item) => isQueuedOrRunning(item.status));
    const activeRestore = artifact.restores.find((item) => isActiveStatus(item.status));
    const recovering = busy || Boolean(activeRestore) || Boolean(activeVerification);
    return {
        activeVerification,
        // A restore that is finishing or already cancelling can no longer be cancelled.
        cancellableRestore:
            activeRestore && !["FINALIZING", "CANCELLING"].includes(activeRestore.status) ? activeRestore : undefined,
        recovering,
        restoreDisabled: recovering || Boolean(artifact.restoreBlockedReason),
        rollback: artifact.restores.find((item) => !isActiveStatus(item.status) && item.undoable && item.targetAppId),
        // Continuous PostgreSQL Backups need their own database; any other restores into another one once its own is gone.
        restorable: policy.kind !== "POSTGRES_PHYSICAL" || Boolean(policy.appId),
        // A Volume Backup is tested on its Volume's Server, so only while the Volume is there.
        testable: isDatabasePolicy(policy) ? Boolean(policy.appId) : Boolean(policy.volumeId),
    };
}

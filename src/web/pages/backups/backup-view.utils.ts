import type { EnvironmentChoice } from "@/shared/contracts/app/backups";
import { formatCron } from "@/shared/format/cron";
import { BACKUP_ENGINE_BY_APP_TYPE } from "@/shared/model/backup-policy-edit.model";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";

export type BackupRunRow = BackupPolicyRow["runs"][number];
type ScheduleFacts = Pick<
    BackupPolicyRow,
    | "kind"
    | "schedule"
    | "retentionMode"
    | "retentionCount"
    | "retentionDays"
    | "keepHourly"
    | "keepDaily"
    | "keepWeekly"
    | "keepMonthly"
    | "keepYearly"
>;

const ACTIVE_STATUSES = new Set(["PREPARING", "PENDING", "RUNNING", "FINALIZING", "CANCELLING"]);
export const isActiveStatus = (status: string) => ACTIVE_STATUSES.has(status);

/** The Backup type each schedule kind is chosen as. */
export const BACKUP_KIND_LABELS: Record<string, string> = {
    DATABASE_LOGICAL: "Database",
    POSTGRES_PHYSICAL: "Continuous PostgreSQL",
    VOLUME: "Volume",
};

/**
 * When it backs up and what it keeps. A PostgreSQL database has a Database and a Continuous PostgreSQL schedule by
 * default, both at the same time of day, so the continuous one says that it restores to any second and that its
 * schedule takes only the full Backups its changes stream on from.
 */
export function scheduleSummary(policy: ScheduleFacts, timeZone?: string): string {
    const when = formatCron(policy.schedule, timeZone);
    const facts =
        policy.kind === "POSTGRES_PHYSICAL"
            ? ["Restores to any second", `Full Backup ${when.charAt(0).toLowerCase()}${when.slice(1)}`]
            : [when];
    return [...facts, retentionLabel(policy)].join(" · ");
}

export function retentionLabel(policy: Omit<ScheduleFacts, "kind" | "schedule">): string {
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

export type LastRunTone = "danger" | "info" | "default";
type RunTimes = { status: string; createdAt: string | Date; finishedAt?: string | Date | null };

/** A schedule's latest Backup in a word or two, and when it ended, or started if it never did; none before the first. */
export function describeLastRun(
    latest: RunTimes | null | undefined,
): { label: string; tone: LastRunTone; at?: string | Date } | undefined {
    if (!latest) return undefined;
    if (isActiveStatus(latest.status)) return { label: "Backing up…", tone: "info" };
    const at = latest.finishedAt ?? latest.createdAt;
    if (latest.status === "FAILED") return { label: "Failed", tone: "danger", at };
    if (latest.status === "CANCELLED") return { label: "Cancelled", tone: "default", at };
    return { label: "Backed up", tone: "default", at };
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
        // A deleted database's logical Backups restore into another database; its other kinds need their own.
        restorable: policy.kind === "DATABASE_LOGICAL" || Boolean(policy.appId),
        // A Volume Backup is tested on its Volume's Server, so only while the Volume is there.
        testable: isDatabasePolicy(policy) ? Boolean(policy.appId) : Boolean(policy.volumeId),
    };
}

/**
 * A restore into a new database names it after the database backed up, and adds it to that database's Environment
 * unless the person picks another of its Project. A deleted database's Project may be gone, so every Environment is
 * offered then.
 */
export function newDatabaseDefaults(
    policy: Pick<BackupPolicyRow, "appId" | "appName" | "projectId" | "environmentId">,
    environments: EnvironmentChoice[],
) {
    const own = environments.find(({ id }) => id === policy.environmentId);
    const projectId = policy.projectId ?? own?.projectId;
    const offered = projectId
        ? environments.filter((environment) => environment.projectId === projectId)
        : environments;
    return {
        name: `${policy.appId ? policy.appName : "database"}-restored`,
        environmentId: own?.id ?? offered[0]?.id,
        environments: offered,
    };
}

/** Any database a person may change can take a Backup of its engine, wherever it runs. */
export function restoreDatabasesOf(
    apps: { id: string; name: string; appType: string; project: { name: string }; environment: { name: string } }[],
) {
    return apps.flatMap((app) => {
        const engine = BACKUP_ENGINE_BY_APP_TYPE[app.appType];
        return engine
            ? [{ id: app.id, name: app.name, place: `${app.project.name} / ${app.environment.name}`, engine }]
            : [];
    });
}

/** A schedule's Backups that restore, newest first, each named by when it was taken and its size. */
export function restorableBackups(policy: BackupPolicyRow, formatDateTime: (date: string) => string) {
    return policy.runs.flatMap((run) =>
        run.status === "COMPLETED" && run.artifact && !run.artifact.restoreBlockedReason
            ? [
                  {
                      artifactId: run.artifact.id,
                      label: [formatDateTime(run.createdAt), ...recoveryPointFacts(run)].join(" · "),
                  },
              ]
            : [],
    );
}

/** What a restore that replaces `name`'s data says before it starts. */
export const replacesDescription = (name: string) =>
    `This deletes the data in ${name} and replaces it with the Backup. Fastploy saves a copy first, so Undo restore brings it back.`;

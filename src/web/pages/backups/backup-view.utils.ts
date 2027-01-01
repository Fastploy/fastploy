import type { EnvironmentChoice } from "@/shared/contracts/app/backups";
import { formatCron } from "@/shared/format/cron";
import { dateParts } from "@/shared/format/date";
import { formatBytes } from "@/shared/format/number";
import { BACKUP_ENGINE_BY_APP_TYPE } from "@/shared/model/backup-policy-edit.model";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";

const DAY_MS = 24 * 60 * 60_000;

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
 * When it backs up and what it keeps. A Continuous PostgreSQL schedule says that it restores to any second and that
 * its schedule takes only the full Backups its changes stream on from.
 */
export function scheduleSummary(policy: ScheduleFacts, timeZone?: string): string {
    const when = formatCron(policy.schedule, timeZone);
    const facts =
        policy.kind === "POSTGRES_PHYSICAL"
            ? ["Restores to any second", `Full Backup ${when.charAt(0).toLowerCase()}${when.slice(1)}`]
            : [when];
    return [...facts, retentionLabel(policy)].join(" · ");
}

/**
 * A row's short schedule: how often it runs, at the time its next run beside it tells, and what it keeps. The rest of
 * scheduleSummary, with the UTC time it is set in, shows on hover.
 */
export function rowSchedule(policy: ScheduleFacts): string {
    const often = formatCron(policy.schedule).replace(/ at \d\d:\d\d UTC$/, "");
    return `${often} · ${retentionLabel(policy)}`;
}

/** What a schedule backs up beside its database's own copy: "Continuous" for a PostgreSQL's changes, a Volume's path. */
export function scheduleLabel(policy: Pick<BackupPolicyRow, "kind" | "name" | "appName">): string | undefined {
    const own = policy.name.startsWith(`${policy.appName} `) ? policy.name.slice(policy.appName.length + 1) : undefined;
    if (own === "backups") return undefined;
    if (own === "continuous backups") return "Continuous";
    return own?.replace(/ backups$/, "") ?? policy.name;
}

/** When a schedule runs next, in the zone picked: the time within a day, the weekday within a week, else the date. */
export function nextRunLabel(at: string, timeZone = "UTC", now = Date.now()): string {
    const parts = dateParts(at, timeZone);
    if (!parts) return "";
    const ahead = new Date(at).getTime() - now;
    const time = `${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
    if (ahead < DAY_MS) return time;
    if (ahead < 7 * DAY_MS) return `${parts.weekday.slice(0, 3)} ${time}`;
    return `${Number(parts.day)} ${parts.month}`;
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
    if (size) facts.push(formatBytes(Number(size)));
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

const isDatabasePolicy = (policy: Pick<BackupPolicyRow, "kind">) =>
    ["DATABASE_LOGICAL", "POSTGRES_PHYSICAL"].includes(policy.kind);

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
        restorable: Boolean(policy.appId),
        // A Volume Backup is tested on its Volume's Server, so only while the Volume is there.
        testable: isDatabasePolicy(policy) ? Boolean(policy.appId) : Boolean(policy.volumeId),
    };
}

/**
 * A restore into a new database names it after the database backed up, and adds it to that database's Environment
 * unless the person picks another of its Project.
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

/**
 * Any database a person may change can take a Backup of its engine, wherever it runs, once a Database schedule of its
 * own is on: the restore saves its data there first.
 */
export function restoreDatabasesOf(
    apps: { id: string; name: string; appType: string; project: { name: string }; environment: { name: string } }[],
    rows: Pick<BackupPolicyRow, "appId" | "kind" | "enabled">[],
) {
    const saving = new Set(rows.flatMap((row) => (row.kind === "DATABASE_LOGICAL" && row.enabled ? row.appId : [])));
    return apps.flatMap((app) => {
        const engine = BACKUP_ENGINE_BY_APP_TYPE[app.appType];
        return engine
            ? [
                  {
                      id: app.id,
                      name: app.name,
                      place: `${app.project.name} / ${app.environment.name}`,
                      engine,
                      canSave: saving.has(app.id),
                  },
              ]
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

/** How long a Volume saved before a restore can come back. */
export const SAVED_VOLUME_KEPT = "for up to 7 days, or less if its Server runs short of space";

/**
 * What a restore that replaces `name`'s data says before it starts. A Continuous PostgreSQL one saves the Volume;
 * any other saves a Backup, kept as its schedule keeps it.
 */
export const replacesDescription = (name: string, kind: string) =>
    `This deletes the data in ${name} and replaces it with the Backup. Fastploy saves a copy first, and Undo restore brings it back ${kind === "POSTGRES_PHYSICAL" ? SAVED_VOLUME_KEPT : "while that copy is kept with its Backups"}.`;

/** What stopping a restore under way does to the data, by how far it came and what it restores into. */
export function stopRestoreWords(kind: string, restore: { status: string; newDatabaseName?: string }): string {
    if (restore.newDatabaseName) return `${restore.newDatabaseName} stays, with only what was restored so far.`;
    if (kind !== "DATABASE_LOGICAL" || restore.status !== "RUNNING")
        return "Nothing was replaced yet: the data stays as it is.";
    return "If its data was already deleted, Fastploy puts back the copy it saved first.";
}

/** Only Backups in a person's own storage can be restored without Fastploy. */
export const hasRecoveryPackage = (policy: Pick<BackupPolicyRow, "kind" | "managedStorage">) =>
    isDatabasePolicy(policy) && !policy.managedStorage;

type RunTick = "ok" | "fail" | "busy" | "none";

/** A schedule's latest Backups, oldest first, as the design's ticks: done, failed, under way, or cancelled. */
export function runTicks(runs: readonly Pick<BackupRunRow, "status">[], count = 14): RunTick[] {
    return runs
        .slice(0, count)
        .map(({ status }): RunTick => {
            if (status === "COMPLETED") return "ok";
            if (status === "FAILED") return "fail";
            return isActiveStatus(status) ? "busy" : "none";
        })
        .reverse();
}

/** The size of a schedule's latest finished Backup, if it has one. */
export function latestSize(policy: Pick<BackupPolicyRow, "runs">): string | undefined {
    return backupSize(
        policy.runs.find((run) => run.status === "COMPLETED" && run.artifact?.sizeBytes)?.artifact?.sizeBytes,
    );
}

/** A Backup's size as people read it; none until it is known. */
export function backupSize(sizeBytes?: string | null): string | undefined {
    return sizeBytes ? formatBytes(Number(sizeBytes)) : undefined;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** How often a schedule runs, where its cron says one interval: hourly, every few hours, daily or weekly. */
function cronEveryMs(schedule: string): number | undefined {
    const [minute, hour, day, month, weekday] = schedule.trim().split(/\s+/);
    if (day !== "*" || month !== "*" || !/^\d+$/.test(minute ?? "")) return undefined;
    if (hour === "*" && weekday === "*") return DAY_MS / 24;
    const step = /^\*\/(\d+)$/.exec(hour ?? "")?.[1];
    if (step && weekday === "*") return (Number(step) * DAY_MS) / 24;
    if (!/^\d+$/.test(hour ?? "")) return undefined;
    if (weekday === "*") return DAY_MS;
    return /^[0-6]$/.test(weekday ?? "") ? 7 * DAY_MS : undefined;
}

/**
 * A schedule someone should look at: its latest Backup failed or was cancelled, its latest Test restore failed, or its
 * last finished Backup is older than two of its intervals, as when the Server stopped taking them.
 */
export function needsAttention(policy: BackupPolicyRow, now = Date.now()): boolean {
    const latest = policy.runs[0]?.status;
    if (latest === "FAILED" || latest === "CANCELLED" || policy.failedTest) return true;
    const every = policy.enabled && !policy.databaseStopped ? cronEveryMs(policy.schedule) : undefined;
    const done = policy.runs.find(({ status }) => status === "COMPLETED");
    return Boolean(every && done && now - Date.parse(done.createdAt) > 2 * every + DAY_MS / 24);
}

/**
 * The page's title, from what the schedules say: the first thing that needs someone, else that the schedules checked
 * are backed up. A database counts as covered by any schedule of its App, Volume ones included; it counts only
 * among the Apps this person may see, so someone who sees only some of them is told it is what they can see.
 */
export function backupsHeadline(
    rows: BackupPolicyRow[],
    apps: readonly { id: string; appType: string }[],
    { seesEveryApp, now = Date.now() }: { seesEveryApp: boolean; now?: number },
): string {
    const attention = rows.filter((policy) => needsAttention(policy, now)).length;
    if (attention > 0) return plural(attention, "schedule needs attention", "schedules need attention");
    const paused = rows.filter(({ enabled, databaseStopped }) => !enabled || databaseStopped).length;
    if (paused > 0) return plural(paused, "schedule is paused", "schedules are paused");
    const covered = new Set(rows.flatMap(({ appId }) => (appId ? [appId] : [])));
    const uncovered = apps.filter((app) => BACKUP_ENGINE_BY_APP_TYPE[app.appType] && !covered.has(app.id)).length;
    if (uncovered > 0) return plural(uncovered, "database has no Backup schedule", "databases have no Backup schedule");
    const waiting = rows.filter((policy) => !policy.runs.some(({ status }) => status === "COMPLETED")).length;
    if (waiting > 0) return plural(waiting, "schedule has no Backup yet", "schedules have no Backup yet");
    if (rows.length === 0) return "No Backup schedules";
    const all = rows.length === 1 ? "The schedule" : `All ${rows.length} schedules`;
    return `${all}${seesEveryApp ? "" : " you can see"} backed up`;
}

/**
 * The schedules whose latest finished Backup or Test restore failed, newest failure first, each with why: a failure a
 * later Backup or test made up for is over. Copies saved before a restore, and cancelled Backups, count as neither.
 */
export function failingSchedules(rows: BackupPolicyRow[]) {
    return rows
        .flatMap((policy) => {
            const run = policy.runs.find(
                (item) => ["COMPLETED", "FAILED"].includes(item.status) && !isSafetyBackup(policy, item),
            );
            if (run?.status === "FAILED") return [{ policy, at: run.createdAt, reason: run.errorMessage }];
            const { failedTest } = policy;
            return failedTest ? [{ policy, at: failedTest.at, reason: failedTest.errorMessage }] : [];
        })
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** Activity shows two weeks; older Backups that still restore stay on their schedule. */
export const ACTIVITY_WINDOW_DAYS = 14;

/** An Activity line from the last two weeks, or one still under way. */
export const inActivityWindow = (at: string, status: string, now: number) =>
    isActiveStatus(status) || now - Date.parse(at) <= ACTIVITY_WINDOW_DAYS * DAY_MS;

type Foldable = { run: Pick<BackupRunRow, "status" | "errorMessage">; restore?: unknown };

/**
 * A day's lines, with the Backups that failed for the same reason, such as while no Server was connected, folded into
 * the newest of them, which lists the others.
 */
export function foldFailures<T extends Foldable>(events: readonly T[]): (T & { alsoFailed: T[] })[] {
    const lines: (T & { alsoFailed: T[] })[] = [];
    const byReason = new Map<string, T & { alsoFailed: T[] }>();
    for (const event of events) {
        const reason =
            !event.restore && event.run.status === "FAILED"
                ? (event.run.errorMessage?.split("\n")[0] ?? "")
                : undefined;
        const first = reason === undefined ? undefined : byReason.get(reason);
        if (first) {
            first.alsoFailed.push(event);
            continue;
        }
        const line = { ...event, alsoFailed: [] };
        if (reason !== undefined) byReason.set(reason, line);
        lines.push(line);
    }
    return lines;
}

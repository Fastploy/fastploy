import { BACKUP_UNREADABLE, type RunnerOutcome, unstartableRunnerReason } from "./backup-task.utils";

/** A Test restore that ended before it could say anything about its Backup, for a reason that may have passed. */
const RETRIED_UNTESTED = [
    "RUNNER_FAILED",
    "RUNNER_IMAGE_UNAVAILABLE",
    "RUNNER_INTERRUPTED",
    "RUNNER_MISSING",
    "RUNNER_RESULT_UNREADABLE",
    "INTERNAL_ERROR",
    "SCHEDULE_FAILED",
    "VOLUME_IMAGE_FAILED",
    "VOLUME_SERVER_UNANSWERED",
];
/** Either the Backup is at fault or its storage or the throwaway database was for a moment; a second try tells. */
const RETRIED_TESTED = ["STORAGE_FAILED", "DATABASE_COMMAND_FAILED"];
/** Room comes back only once someone makes some, so a second try would end the same. */
const UNTESTED = [...RETRIED_UNTESTED, "DISK_FULL", "NO_ROOM_TO_TEST", "SERVER_LOW_ON_SPACE", "IMAGES_NOT_COPIED"];

export const isRetried = (errorCode: string) => [...RETRIED_UNTESTED, ...RETRIED_TESTED].includes(errorCode);
export const isUntested = (errorCode: string | null) => UNTESTED.includes(errorCode ?? "");

const MESSAGES: Record<string, string> = {
    VOLUME_MANIFEST_MISMATCH: "The Backup's files don't match its manifest, so it would not restore.",
    STORAGE_FAILED: BACKUP_UNREADABLE,
    RUNNER_DEADLINE_EXCEEDED: "The test restore ran past its 24-hour limit.",
    RUNNER_RESULT_UNREADABLE: "Fastploy couldn't confirm the test restore finished.",
    RUNNER_INTERRUPTED:
        "The Server restarted or lost the test restore while it ran, so this Backup wasn't tested. Fastploy found nothing wrong with the Backup. Test it again.",
    DISK_FULL:
        "The Server ran out of disk space during the test restore, so this Backup wasn't tested. Fastploy found nothing wrong with the Backup. Free up disk space on the Server, then test it again.",
    WAL_ARCHIVE_HOLE:
        "WAL is missing from this database's archive, so this Backup restores only up to the missing part. Take a new Backup: it restores to the latest data again.",
};
/** What comes before the reason the Server or the backup tool gave. */
const LEADS: Record<string, string> = {
    RUNNER_FAILED: "The Server couldn't run the test restore",
    DATABASE_COMMAND_FAILED: "The database of the test restore didn't take the Backup",
};
const REASON_LENGTH = 300;

/** The runner removes its secrets from the line; a database's errors go on below it with rows and statements. */
function reasonOf({ errorCode, detail }: { errorCode: string; detail: string }): string {
    const line =
        errorCode === "RUNNER_FAILED"
            ? detail
            : (/^backup runner error: .*?\([A-Z_]+\): (.+)$/m.exec(detail)?.[1] ?? "");
    const reason = line.trim().split("\n")[0].replace(/\.$/, "");
    return reason.length > REASON_LENGTH ? `${reason.slice(0, REASON_LENGTH)}…` : reason;
}

export function testRestoreFailure(outcome: Extract<RunnerOutcome, { completed: false }>): string {
    const known = unstartableRunnerReason(outcome) ?? MESSAGES[outcome.errorCode];
    if (known) return known;
    const lead = LEADS[outcome.errorCode] ?? "The test restore failed";
    const reason = reasonOf(outcome);
    return reason ? `${lead}: ${reason}.` : `${lead}. Its Server gave no reason.`;
}

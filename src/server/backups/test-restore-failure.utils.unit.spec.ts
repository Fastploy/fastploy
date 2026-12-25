import { runnerOutcome } from "./backup-task.utils";
import { isRetried, isUntested, testRestoreFailure } from "./test-restore-failure.utils";

const failure = (task: { output?: string; error?: string }) => {
    const outcome = runnerOutcome({
        state: "FAILED",
        output: null,
        error: null,
        cancelled: false,
        timedOut: false,
        lost: false,
        ...task,
    });
    if (outcome.completed) throw new Error("The task failed, so its outcome cannot be complete.");
    return outcome;
};
const runner = (errorCode: string, cause: string) =>
    [
        `backup runner error: backup operation failed (${errorCode}): ${cause}`,
        JSON.stringify({ version: 1, status: "FAILED", errorCode }),
    ].join("\n");

describe("why a Test restore failed", () => {
    it("says what the Server could not do", () => {
        const outcome = failure({
            error: "The sidecar database's container was not made: the image vector (registry/postgres@sha256:58df): not found.",
        });

        expect(testRestoreFailure(outcome)).toBe(
            "The Server couldn't run the test restore: The sidecar database's container was not made: the image vector (registry/postgres@sha256:58df): not found.",
        );
        expect(isUntested(outcome.errorCode)).toBe(true);
    });

    it("says what the database answered, without the statement and rows below it", () => {
        const cause =
            "command failed: exit status 1: pg_restore: error: ERROR: syntax error\nDETAIL: Key (email)=(a@b.c)";

        expect(testRestoreFailure(failure({ output: runner("DATABASE_COMMAND_FAILED", cause) }))).toBe(
            "The database of the test restore didn't take the Backup: command failed: exit status 1: pg_restore: error: ERROR: syntax error.",
        );
    });

    it("names the reason of a failure it has no words for, cut to a readable length", () => {
        expect(testRestoreFailure(failure({ output: runner("INTERNAL_ERROR", "x".repeat(400)) }))).toBe(
            `The test restore failed: ${"x".repeat(300)}….`,
        );
        expect(testRestoreFailure(failure({}))).toBe(
            "The Server couldn't run the test restore. Its Server gave no reason.",
        );
    });

    it("keeps the words of the failures it knows", () => {
        expect(testRestoreFailure(failure({ output: runner("VOLUME_MANIFEST_MISMATCH", "sha256") }))).toBe(
            "The Backup's files don't match its manifest, so it would not restore.",
        );
    });

    it("tries again what may have passed, and not what the Backup or a full Server would only repeat", () => {
        for (const code of ["RUNNER_FAILED", "RUNNER_INTERRUPTED", "STORAGE_FAILED", "DATABASE_COMMAND_FAILED"])
            expect(isRetried(code)).toBe(true);
        for (const code of ["EXTENSIONS_MISSING", "VOLUME_MANIFEST_MISMATCH", "WAL_ARCHIVE_HOLE", "DISK_FULL"])
            expect(isRetried(code)).toBe(false);
        expect(isUntested("STORAGE_FAILED")).toBe(false);
        expect(isUntested(null)).toBe(false);
    });
});

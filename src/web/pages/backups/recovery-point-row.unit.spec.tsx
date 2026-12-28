import { render, screen } from "@testing-library/react";
import type { BackupPolicyRow, PastRetention } from "@/shared/model/backup-policy-row.model";
import { RecoveryPointRow } from "./recovery-point-row";

const policy: BackupPolicyRow = {
    id: "policy-1",
    name: "Nightly",
    kind: "DATABASE_LOGICAL",
    schedule: "0 2 * * *",
    enabled: true,
    retentionMode: "COUNT",
    retentionCount: 7,
    retentionDays: null,
    keepHourly: null,
    keepDaily: null,
    keepWeekly: null,
    keepMonthly: null,
    keepYearly: null,
    maxAttempts: 3,
    appName: "db",
    projectName: "Shop",
    storageName: "Fastploy Backups",
    managedStorage: true,
    runs: [],
};

function renderRow(pastRetention?: PastRetention, schedule: Partial<BackupPolicyRow> = {}) {
    const run = {
        id: "run-1",
        status: "COMPLETED",
        trigger: "SCHEDULED",
        createdAt: "2026-12-10T02:00:00Z",
        errorMessage: null,
        attemptCount: 1,
        artifact: {
            id: "artifact-1",
            kind: "DATABASE_LOGICAL",
            completedAt: "2026-12-10T02:01:00Z",
            pastRetention,
            restores: [],
            verifications: [],
        },
    };
    const row = { ...policy, ...schedule };
    return render(
        <ul>
            <RecoveryPointRow policy={{ ...row, runs: [run] }} run={run} />
        </ul>,
    );
}

describe("RecoveryPointRow", () => {
    it.each([
        [
            "IN_USE",
            "Kept: in use",
            "This one stays while a restore or Test restore uses it, or Undo restore still needs it.",
        ],
        [
            "TESTED",
            "Kept: newest tested",
            "This one stays as the newest Backup a Test restore passed, so one known-good Backup remains.",
        ],
        ["NEEDED", "Kept: a newer Backup needs it", "This one stays because a newer Backup builds on it."],
        ["DUE", "Deleted after next Backup", "Nothing keeps this one, so it goes after the next Backup."],
    ] as const)("says why a Backup past the schedule's count is still there (%s)", (reason, label, why) => {
        renderRow(reason);

        expect(screen.getByText(label).getAttribute("title")).toBe(`This schedule keeps 7 Backups. ${why}`);
    });

    it("names the schedule's own rule when it keeps days", () => {
        renderRow("TESTED", { retentionMode: "TIME", retentionDays: 30 });

        expect(screen.getByText("Kept: newest tested").getAttribute("title")).toMatch(
            /^This schedule keeps 30 days\. /,
        );
    });

    it("says nothing about retention for a Backup the schedule keeps anyway", () => {
        renderRow();

        expect(screen.queryByText(/^Kept:|^Deleted after/)).toBeNull();
    });
});

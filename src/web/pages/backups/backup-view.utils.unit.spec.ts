import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import {
    describeLastRun,
    recoveryPointFacts,
    recoveryPointWait,
    retentionLabel,
    scheduleSummary,
    schedulesNeedingAttention,
} from "./backup-view.utils";

describe("describeLastRun", () => {
    const run = (status: string, finishedAt?: string) => ({ status, createdAt: "2026-12-13T02:00:00Z", finishedAt });
    it("says how the latest Backup went and when it ended, or started if it never ended", () => {
        expect(describeLastRun(undefined)).toBeUndefined();
        expect(describeLastRun(null)).toBeUndefined();
        expect(describeLastRun(run("RUNNING"))).toEqual({ label: "Backing up…", tone: "info" });
        expect(describeLastRun(run("COMPLETED", "2026-12-13T02:03:00Z"))).toEqual({
            label: "Backed up",
            tone: "default",
            at: "2026-12-13T02:03:00Z",
        });
        expect(describeLastRun(run("FAILED"))).toEqual({ label: "Failed", tone: "danger", at: "2026-12-13T02:00:00Z" });
        expect(describeLastRun(run("CANCELLED"))?.label).toBe("Cancelled");
    });
});

describe("retentionLabel", () => {
    const base = { retentionCount: null, retentionDays: null } as unknown as BackupPolicyRow;
    it("says how much is kept for each retention mode", () => {
        expect(retentionLabel({ ...base, retentionMode: "COUNT", retentionCount: 1 })).toBe("Keeps 1 Backup");
        expect(retentionLabel({ ...base, retentionMode: "COUNT", retentionCount: 14 })).toBe("Keeps 14 Backups");
        expect(retentionLabel({ ...base, retentionMode: "TIME", retentionDays: 30 })).toBe("Keeps 30 days");
        expect(retentionLabel({ ...base, retentionMode: "GFS", keepDaily: 7, keepWeekly: 4, keepHourly: 0 })).toBe(
            "Keeps 7 daily, 4 weekly",
        );
    });
});

describe("scheduleSummary", () => {
    const schedule = {
        schedule: "0 3 * * *",
        retentionMode: "COUNT",
        retentionCount: 7,
        retentionDays: null,
        keepHourly: null,
        keepDaily: null,
        keepWeekly: null,
        keepMonthly: null,
        keepYearly: null,
    };
    it("says when a schedule backs up, and that a continuous one's schedule takes its full Backups", () => {
        expect(scheduleSummary({ ...schedule, kind: "DATABASE_LOGICAL" })).toBe(
            "Every day at 03:00 UTC · Keeps 7 Backups",
        );
        expect(scheduleSummary({ ...schedule, kind: "POSTGRES_PHYSICAL" })).toBe(
            "Restores to any second · Full Backup every day at 03:00 UTC · Keeps 7 Backups",
        );
        expect(scheduleSummary({ ...schedule, kind: "VOLUME", retentionMode: "TIME", retentionDays: 7 })).toBe(
            "Every day at 03:00 UTC · Keeps 7 days",
        );
    });
});

describe("statuses", () => {
    it("flags schedules whose latest Backup failed", () => {
        const run = (status: string) => ({ status }) as BackupPolicyRow["runs"][number];
        const rows = [
            { name: "a", runs: [run("FAILED"), run("COMPLETED")] },
            { name: "b", runs: [run("COMPLETED"), run("FAILED")] },
            { name: "c", runs: [] },
        ] as unknown as BackupPolicyRow[];
        expect(schedulesNeedingAttention(rows).map(({ name }) => name)).toEqual(["a"]);
    });
});

describe("recoveryPointFacts", () => {
    const run = (overrides: Partial<BackupPolicyRow["runs"][number]>) =>
        ({ status: "COMPLETED", ...overrides }) as BackupPolicyRow["runs"][number];
    const verification = (tableCount?: number) => ({
        id: "v",
        status: "COMPLETED",
        createdAt: "",
        restoreVerified: true,
        tableCount,
    });

    it("gives the size and how the latest Test restore went, and nothing for an untested Backup", () => {
        expect(recoveryPointFacts(run({}))).toEqual([]);
        expect(
            recoveryPointFacts(
                run({
                    artifact: {
                        id: "a",
                        kind: "DATABASE_LOGICAL",
                        restores: [],
                        verifications: [
                            { ...verification(), status: "FAILED", restoreVerified: false },
                            verification(2),
                        ],
                    },
                }),
            ),
        ).toEqual(["Test failed"]);
        expect(
            recoveryPointFacts(
                run({
                    artifact: {
                        id: "a",
                        kind: "DATABASE_LOGICAL",
                        sizeBytes: "2048",
                        restores: [],
                        verifications: [verification(1)],
                    },
                }),
            ),
        ).toEqual(["2 KB", "Test passed · 1 table"]);
        expect(
            recoveryPointFacts(
                run({ artifact: { id: "a", kind: "VOLUME", restores: [], verifications: [verification()] } }),
            ),
        ).toEqual(["Test passed"]);
        expect(recoveryPointFacts(run({ status: "FAILED" }))).toEqual([]);
    });
});

describe("recoveryPointWait", () => {
    const WAIT = "Server web-1 is still deleting Volumes to make room for the Volume its Test restore writes.";
    const run = (verifications: { status: string; errorMessage?: string }[]) =>
        ({
            id: "r",
            status: "COMPLETED",
            trigger: "SCHEDULED",
            createdAt: "",
            errorMessage: null,
            attemptCount: 1,
            artifact: {
                id: "a",
                kind: "VOLUME",
                restores: [],
                verifications: verifications.map((item) => ({
                    id: "v",
                    createdAt: "",
                    restoreVerified: false,
                    ...item,
                })),
            },
        }) satisfies BackupPolicyRow["runs"][number];

    it("says why a Test restore under way waits, without the Agent's own words, and nothing once it ended", () => {
        expect(recoveryPointWait(run([{ status: "PENDING", errorMessage: `${WAIT}\na Volume does not fit` }]))).toBe(
            WAIT,
        );
        expect(recoveryPointWait(run([{ status: "PENDING" }]))).toBeUndefined();
        expect(
            recoveryPointWait(run([{ status: "FAILED", errorMessage: "The test restore failed." }])),
        ).toBeUndefined();
    });
});

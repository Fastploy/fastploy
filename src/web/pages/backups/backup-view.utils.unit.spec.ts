import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { recoveryPointFacts, retentionLabel, schedulesNeedingAttention } from "./backup-view.utils";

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

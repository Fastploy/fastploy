import { backupPolicyEditModel } from "./backup-policy-edit.model";

const base = {
    appId: "app-1",
    storageConnectionId: "5f0c7a52-3b2b-4a54-9c8f-6a3a4d4a5b10",
    name: "Nightly",
    kind: "DATABASE_LOGICAL",
    schedule: "0 2 * * *",
    retentionCount: 7,
};

const issues = (input: Record<string, unknown>) =>
    backupPolicyEditModel.safeParse({ ...base, ...input }).error?.issues.map(({ path, message }) => ({
        path: path.join("."),
        message,
    })) ?? [];

describe("backupPolicyEditModel", () => {
    it("accepts a count-retention database policy and applies defaults", () => {
        expect(backupPolicyEditModel.parse(base)).toMatchObject({ enabled: true, retentionMode: "COUNT" });
    });

    it("requires a Volume for Volume Backups, kept by any retention", () => {
        expect(issues({ kind: "VOLUME", retentionMode: "TIME", retentionDays: 30 })).toEqual([
            { path: "volumeId", message: "Select a Volume." },
        ]);
        expect(issues({ kind: "VOLUME", volumeId: "volume-1", retentionMode: "TIME", retentionDays: 7 })).toEqual([]);
        expect(issues({ kind: "VOLUME", volumeId: "volume-1" })).toEqual([]);
    });

    it.each([
        [{ retentionCount: undefined }, "retentionCount", "Set how many Backups to keep."],
        [{ retentionMode: "TIME" }, "retentionDays", "Set how many days to keep Backups."],
        [{ retentionMode: "GFS", keepDaily: 0 }, "keepDaily", "Keep at least one GFS tier."],
        [{ verificationMode: "SCHEDULED" }, "verificationSchedule", "Set a test restore schedule."],
        [
            { kind: "VOLUME", volumeId: "volume-1", verificationMode: "SCHEDULED" },
            "verificationSchedule",
            "Set a test restore schedule.",
        ],
    ])("reports the missing setting for %j", (input, path, message) => {
        expect(issues(input)).toEqual([{ path, message }]);
    });

    it.each([
        { retentionMode: "TIME", retentionDays: 30 },
        { retentionMode: "GFS", keepYearly: 1 },
        { verificationMode: "SCHEDULED", verificationSchedule: "0 5 * * 0" },
        { verificationMode: "AFTER_BACKUP" },
        { kind: "VOLUME", volumeId: "volume-1", verificationMode: "SCHEDULED", verificationSchedule: "30 4 * * 0" },
    ])("accepts the complete settings %j", (input) => {
        expect(issues(input)).toEqual([]);
    });
});

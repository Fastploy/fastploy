import backupRetentionUtils, { BACKUP_USES } from "./backup-retention.utils";

describe("BackupRetentionUtils", () => {
    it("expires recovery points beyond the configured count while always retaining the newest", () => {
        const artifacts = [
            { id: "oldest", completedAt: new Date("2026-07-13T12:00:00Z") },
            { id: "newest", completedAt: new Date("2026-07-15T12:00:00Z") },
            { id: "middle", completedAt: new Date("2026-07-14T12:00:00Z") },
        ];

        expect(
            backupRetentionUtils.expiredArtifactIds(
                { retentionMode: "COUNT", retentionCount: 2 },
                artifacts,
                new Date("2026-07-16T12:00:00Z"),
            ),
        ).toEqual(["oldest"]);
    });

    it("expires recovery points older than the configured time window", () => {
        const artifacts = [
            { id: "expired", completedAt: new Date("2026-07-13T11:59:59Z") },
            { id: "boundary", completedAt: new Date("2026-07-14T12:00:00Z") },
            { id: "newest", completedAt: new Date("2026-07-15T12:00:00Z") },
        ];

        expect(
            backupRetentionUtils.expiredArtifactIds(
                { retentionMode: "TIME", retentionDays: 2 },
                artifacts,
                new Date("2026-07-16T12:00:00Z"),
            ),
        ).toEqual(["expired"]);
    });

    it("retains one recovery point for each configured GFS time bucket", () => {
        const reference = new Date("2025-06-18T12:00:00Z");
        const artifacts = Array.from({ length: 20 }, (_, index) => ({
            id: `day-${index}`,
            completedAt: new Date(reference.getTime() - index * 24 * 60 * 60 * 1_000),
        }));

        expect(
            backupRetentionUtils.expiredArtifactIds(
                {
                    retentionMode: "GFS",
                    keepDaily: 7,
                    keepWeekly: 4,
                    keepMonthly: 1,
                    keepYearly: 0,
                },
                artifacts,
                reference,
            ),
        ).toEqual(artifacts.filter((_, index) => ![0, 1, 2, 3, 4, 5, 6, 10, 17].includes(index)).map(({ id }) => id));
    });

    it("keeps every ancestor required by a retained incremental recovery point", () => {
        const artifacts = [
            { id: "full", completedAt: new Date("2026-07-13T12:00:00Z"), parentArtifactId: null },
            { id: "incremental-1", completedAt: new Date("2026-07-14T12:00:00Z"), parentArtifactId: "full" },
            {
                id: "incremental-2",
                completedAt: new Date("2026-07-15T12:00:00Z"),
                parentArtifactId: "incremental-1",
            },
        ];

        expect(
            backupRetentionUtils.deletableArtifactIds(
                { retentionMode: "COUNT", retentionCount: 1 },
                artifacts,
                [],
                new Date("2026-07-16T12:00:00Z"),
            ),
        ).toEqual([]);
    });

    it("deletes an expired physical chain from child to parent", () => {
        const artifacts = [
            { id: "old-full", completedAt: new Date("2026-07-12T12:00:00Z"), parentArtifactId: null },
            { id: "old-incremental", completedAt: new Date("2026-07-13T12:00:00Z"), parentArtifactId: "old-full" },
            { id: "new-full", completedAt: new Date("2026-07-15T12:00:00Z"), parentArtifactId: null },
        ];

        expect(
            backupRetentionUtils.deletableArtifactIds(
                { retentionMode: "COUNT", retentionCount: 1 },
                artifacts,
                [],
                new Date("2026-07-16T12:00:00Z"),
            ),
        ).toEqual(["old-incremental", "old-full"]);
    });

    it("keeps the newest Backup a test restore proved, with its chain, whatever the retention", () => {
        const artifacts = [
            {
                id: "verified-full",
                completedAt: new Date("2026-07-11T12:00:00Z"),
                parentArtifactId: null,
                lastVerifiedAt: new Date("2026-07-11T13:00:00Z"),
            },
            {
                id: "verified-incremental",
                completedAt: new Date("2026-07-12T12:00:00Z"),
                parentArtifactId: "verified-full",
                lastVerifiedAt: new Date("2026-07-12T13:00:00Z"),
            },
            { id: "unchecked", completedAt: new Date("2026-07-13T12:00:00Z"), parentArtifactId: null },
            { id: "newest", completedAt: new Date("2026-07-15T12:00:00Z"), parentArtifactId: null },
        ];

        expect(
            backupRetentionUtils.deletableArtifactIds(
                { retentionMode: "COUNT", retentionCount: 1 },
                artifacts,
                [],
                new Date("2026-07-16T12:00:00Z"),
            ),
        ).toEqual(["unchecked"]);
    });

    it("keeps the complete chain used by an active restore or verification", () => {
        const artifacts = [
            { id: "old-full", completedAt: new Date("2026-07-12T12:00:00Z"), parentArtifactId: null },
            { id: "old-incremental", completedAt: new Date("2026-07-13T12:00:00Z"), parentArtifactId: "old-full" },
            { id: "new-full", completedAt: new Date("2026-07-15T12:00:00Z"), parentArtifactId: null },
        ];

        expect(
            backupRetentionUtils.deletableArtifactIds(
                { retentionMode: "COUNT", retentionCount: 1 },
                artifacts,
                ["old-incremental"],
                new Date("2026-07-16T12:00:00Z"),
            ),
        ).toEqual([]);
    });
    it("says what keeps each Backup the rule alone would delete, keeping only the newest tested one for its test", () => {
        const artifacts = [
            { id: "newest", completedAt: new Date("2026-07-16T12:00:00Z"), parentArtifactId: "base" },
            { id: "base", completedAt: new Date("2026-07-15T12:00:00Z"), parentArtifactId: null },
            {
                id: "tested",
                completedAt: new Date("2026-07-14T12:00:00Z"),
                lastVerifiedAt: new Date("2026-07-14T13:00:00Z"),
            },
            {
                id: "tested-earlier",
                completedAt: new Date("2026-07-13T12:00:00Z"),
                lastVerifiedAt: new Date("2026-07-13T13:00:00Z"),
            },
            { id: "parent-of-in-use", completedAt: new Date("2026-07-12T12:00:00Z") },
            { id: "in-use", completedAt: new Date("2026-07-11T12:00:00Z"), parentArtifactId: "parent-of-in-use" },
            { id: "due", completedAt: new Date("2026-07-10T12:00:00Z") },
        ];

        const pastRetention = backupRetentionUtils.pastRetention(
            { retentionMode: "COUNT", retentionCount: 1 },
            artifacts,
            ["in-use"],
            new Date("2026-07-17T12:00:00Z"),
        );

        expect(Object.fromEntries(pastRetention)).toEqual({
            base: "NEEDED",
            tested: "TESTED",
            "tested-earlier": "DUE",
            "parent-of-in-use": "NEEDED",
            "in-use": "IN_USE",
            due: "DUE",
        });
        expect(
            backupRetentionUtils.deletableArtifactIds(
                { retentionMode: "COUNT", retentionCount: 1 },
                artifacts,
                ["in-use"],
                new Date("2026-07-17T12:00:00Z"),
            ),
        ).toEqual(["tested-earlier", "due"]);
        const tested = backupRetentionUtils.pastRetention(
            { retentionMode: "COUNT", retentionCount: 1 },
            artifacts,
            ["tested"],
            new Date("2026-07-17T12:00:00Z"),
        );
        expect(tested.get("tested")).toBe("IN_USE");
    });

    it("counts a Backup in use when anything in BACKUP_USES needs it", () => {
        const counts = { restoreRuns: 0, safetyForRestores: 0, verifications: 0 };
        expect(backupRetentionUtils.inUse({ _count: counts })).toBe(false);
        for (const use of Object.keys(BACKUP_USES) as Array<keyof typeof BACKUP_USES>) {
            expect(backupRetentionUtils.inUse({ _count: { ...counts, [use]: 1 } })).toBe(true);
        }
    });

    it("enforces only a live schedule that still has its App and its database or Volume", () => {
        const live = {
            deletedAt: null,
            environmentId: "environment-1",
            appId: "app-1",
            kind: "DATABASE_LOGICAL",
            volumeId: null,
            databaseEngine: "POSTGRESQL",
        };
        expect(backupRetentionUtils.enforces(live)).toBe(true);
        expect(backupRetentionUtils.enforces({ ...live, kind: "VOLUME", volumeId: "volume-1" })).toBe(true);
        expect(backupRetentionUtils.enforces({ ...live, deletedAt: new Date() })).toBe(false);
        expect(backupRetentionUtils.enforces({ ...live, appId: null })).toBe(false);
        expect(backupRetentionUtils.enforces({ ...live, environmentId: null })).toBe(false);
        expect(backupRetentionUtils.enforces({ ...live, databaseEngine: null })).toBe(false);
        expect(backupRetentionUtils.enforces({ ...live, kind: "VOLUME" })).toBe(false);
    });
});

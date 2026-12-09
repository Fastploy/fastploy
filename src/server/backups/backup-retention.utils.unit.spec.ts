import backupRetentionUtils from "./backup-retention.utils";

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
});

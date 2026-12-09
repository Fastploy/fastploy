import {
    backupRunnerDatabase,
    backupRunnerPhysicalPlan,
    backupRunnerRestoreArtifacts,
} from "./backup-runner-input.utils";

describe("Backup runner input projections", () => {
    it("maps database fields without copying the internal connection URL and scopes Mongo authentication", () => {
        const database = {
            hostname: "database.internal",
            port: 5432,
            databaseName: "app",
            username: "user",
            password: "password",
            internalConnectionUrl: "private://not-a-runner-field",
        };
        expect(backupRunnerDatabase(database, "18")).toEqual({
            host: "database.internal",
            port: 5432,
            name: "app",
            username: "user",
            password: "password",
            version: "18",
            sslMode: "disable",
            authSource: undefined,
        });
        expect(backupRunnerDatabase(database, "8", "MONGODB").authSource).toBe("admin");
    });

    it("preserves physical backup parent identity, manifest naming and the storage the parent is read from", () => {
        expect(backupRunnerPhysicalPlan(undefined, "policy-1", "new-object")).toBeUndefined();
        expect(backupRunnerPhysicalPlan({ type: "FULL" }, "policy-1", "new-object")).toEqual({
            type: "FULL",
            slotName: "fp_base_policy1",
            walSlotName: "fp_wal_policy1",
            manifestObjectKey: "new-object.pg-manifest",
            parentArtifactId: undefined,
            parentManifestObjectKey: undefined,
            parentStorage: undefined,
        });
        expect(
            backupRunnerPhysicalPlan(
                { type: "INCREMENTAL", parent: { id: "parent", objectKey: "parent-object" } },
                "policy-1",
                "new-object",
                { bucket: "backups" },
            ),
        ).toEqual({
            type: "INCREMENTAL",
            slotName: "fp_base_policy1",
            walSlotName: "fp_wal_policy1",
            manifestObjectKey: "new-object.pg-manifest",
            parentArtifactId: "parent",
            parentManifestObjectKey: "parent-object.pg-manifest",
            parentStorage: { bucket: "backups" },
        });
    });

    it("retains the resolved full-to-incremental chain order and WAL coordinates", () => {
        const completedAt = new Date("2026-01-01T00:00:00.000Z");
        const full = {
            id: "full",
            kind: "POSTGRES_PHYSICAL_FULL",
            objectKey: "full-object",
            codec: "ZSTD",
            timelineId: "3",
            walEnd: "0/100",
            completedAt,
        };
        const incremental = {
            ...full,
            id: "incremental",
            kind: "POSTGRES_PHYSICAL_INCREMENTAL",
            objectKey: "incremental-object",
            walEnd: "0/200",
        };
        expect(backupRunnerRestoreArtifacts([full, incremental])).toEqual([
            {
                type: "FULL",
                artifactId: "full",
                objectKey: "full-object",
                manifestObjectKey: "full-object.pg-manifest",
                codec: "ZSTD",
                timelineId: "3",
                walEnd: "0/100",
                completedAt: completedAt.toISOString(),
            },
            {
                type: "INCREMENTAL",
                artifactId: "incremental",
                objectKey: "incremental-object",
                manifestObjectKey: "incremental-object.pg-manifest",
                codec: "ZSTD",
                timelineId: "3",
                walEnd: "0/200",
                completedAt: completedAt.toISOString(),
            },
        ]);
    });
});

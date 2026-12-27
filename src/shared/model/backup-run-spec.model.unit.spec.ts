import { backupRunSpecModel } from "./backup-run-spec.model";

const base = {
    version: 1,
    action: "BACKUP",
    engine: "VOLUME",
    organizationId: "organization-1",
    computeId: "compute-1",
    environmentId: "environment-1",
    policyId: "policy-1",
    runId: "run-1",
    artifactId: "5d3b0a36-7d44-4b0e-b4a0-8f7bb7c6c7a1",
    objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/volume.data",
    recoveryKey: "recovery-key",
    volume: { path: "/fastploy/volume" },
    storage: {
        endpoint: "https://s3.example.test",
        region: "eu",
        bucket: "backups",
        accessKey: "key",
        secretKey: "secret",
        usePathStyle: true,
        skipTlsVerify: false,
    },
};
const database = {
    host: "db",
    port: 5432,
    name: "app",
    username: "app",
    password: "secret",
    version: "18",
};

const issues = (patch: Record<string, unknown>) =>
    backupRunSpecModel
        .safeParse({ ...base, ...patch })
        .error?.issues.map(({ path, message }) => ({ path: path.join("."), message })) ?? [];

describe("a backup runner's spec", () => {
    it("takes a Volume Backup and restore of a Volume's path, without a database", () => {
        for (const action of ["BACKUP", "RESTORE"]) expect(issues({ action })).toEqual([]);
    });

    it("refuses a Volume Backup without its path, with a database, or for another action, such as a verification", () => {
        expect(issues({ volume: undefined })).toEqual([{ path: "volume", message: "The Volume's path is required." }]);
        expect(issues({ database })).toEqual([{ path: "database", message: "A Volume Backup has no database." }]);
        // A Test restore restores into a throwaway Volume instead.
        for (const action of ["WAL_STREAM", "VERIFY"])
            expect(issues({ action })).toContainEqual({
                path: "action",
                message: "A Volume Backup is backed up or restored.",
            });
    });

    it("refuses a path that climbs out of the task's Volume or is not absolute", () => {
        expect(issues({ volume: { path: "/fastploy/../etc" } })).toEqual([
            { path: "volume.path", message: "A clean path." },
        ]);
        expect(issues({ volume: { path: "fastploy/volume" } })).toHaveLength(1);
    });

    it("still needs a database, and no Volume, for a database engine", () => {
        expect(issues({ engine: "POSTGRESQL", volume: undefined })).toEqual([
            { path: "database", message: "Database connection is required." },
        ]);
        expect(issues({ engine: "POSTGRESQL", database })).toEqual([
            { path: "volume", message: "A physical restore and a Test restore name the Volume they fill." },
        ]);
        expect(issues({ engine: "POSTGRESQL", database, volume: undefined })).toEqual([]);
    });

    const chain = {
        artifacts: [
            {
                type: "FULL",
                artifactId: "5d3b0a36-7d44-4b0e-b4a0-8f7bb7c6c7a1",
                objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
                manifestObjectKey:
                    "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data.pg-manifest",
                codec: "ZSTD",
                timelineId: "1",
                walEnd: "0/3000100",
                completedAt: "2026-12-08T00:00:00.000Z",
            },
        ],
        includeWal: true,
        walObjectPrefix: "organizations/organization-1/backup-policies/policy-1/runs/wal/1",
        ownerUid: 70,
        ownerGid: 70,
    };

    it("restores PostgreSQL into a new Volume, and tests every database Backup in a throwaway one", () => {
        const restore = { action: "PHYSICAL_RESTORE", engine: "POSTGRESQL", database };
        expect(issues({ ...restore, volume: { path: "/restore" }, physicalRestore: chain })).toEqual([]);
        const testRestore = { ...restore, physicalRestore: { ...chain, verify: true } };
        expect(issues({ ...testRestore, volume: { path: "/restore" } })).toEqual([]);
        const dump = { action: "VERIFY", engine: "MYSQL", database };
        expect(issues({ ...dump, volume: { path: "/restore" } })).toEqual([]);
        for (const without of [testRestore, dump])
            expect(issues({ ...without, volume: undefined })).toEqual([
                { path: "volume", message: "A physical restore and a Test restore name the Volume they fill." },
            ]);
    });

    it("reads an incremental Backup's parent with a credential of its own, and a full one's with none", () => {
        const backup = { action: "PHYSICAL_BACKUP", engine: "POSTGRESQL", database, volume: undefined };
        const physical = {
            type: "INCREMENTAL",
            slotName: "fp_base_policy1",
            manifestObjectKey: `${base.objectKey}.pg-manifest`,
            parentArtifactId: "5d3b0a36-7d44-4b0e-b4a0-8f7bb7c6c7a2",
            parentManifestObjectKey:
                "organizations/organization-1/backup-policies/policy-1/runs/run-0/artifact.data.pg-manifest",
        };
        expect(issues({ ...backup, physical: { ...physical, parentStorage: base.storage } })).toEqual([]);
        expect(issues({ ...backup, physical })).toEqual([
            { path: "physical", message: "Incremental Backup parent is required." },
        ]);
        expect(
            issues({
                ...backup,
                physical: {
                    type: "FULL",
                    slotName: "fp_base_policy1",
                    manifestObjectKey: physical.manifestObjectKey,
                    parentStorage: base.storage,
                },
            }),
        ).toEqual([{ path: "physical", message: "A full Backup reads no parent." }]);
    });

    it("streams WAL with the credential from its file and no storage of its own", () => {
        const stream = {
            action: "WAL_STREAM",
            engine: "POSTGRESQL",
            database,
            volume: undefined,
            objectKey: "organizations/organization-1/backup-policies/policy-1/runs/wal",
            wal: {
                slotName: "fp_wal_policy1",
                objectPrefix: "organizations/organization-1/backup-policies/policy-1/runs/wal",
                generation: 1,
                credentialFile: "/run/fastploy/storage/credential.json",
                uploadIntervalSeconds: 60,
            },
        };
        expect(issues({ ...stream, storage: undefined })).toEqual([]);
        expect(issues(stream)).toEqual([
            {
                path: "storage",
                message: "A WAL stream reads its credential from a file; every other run carries one.",
            },
        ]);
    });
});

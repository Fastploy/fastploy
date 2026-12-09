import backupPolicyUtils from "./backup-policy.utils";

describe("backup-policy.utils", () => {
    it.each([
        ["POSTGRES", "postgres:18-alpine", { engine: "POSTGRESQL", version: "18" }],
        ["POSTGRES", "ghcr.io/fastploy/postgres:18.6@sha256:abc", { engine: "POSTGRESQL", version: "18.6" }],
        ["POSTGRES", "postgres:19.0-trixie", { engine: "POSTGRESQL", version: "19.0" }],
        ["MYSQL", "mysql:9", { engine: "MYSQL", version: "9" }],
        ["MARIADB", "mariadb:11.4", { engine: "MARIADB", version: "11.4" }],
        ["MONGODB", "mongo:7", { engine: "MONGODB", version: "7" }],
        ["CLICKHOUSE", "clickhouse/clickhouse-server:26.8.14.3@sha256:abc", { engine: "CLICKHOUSE", version: "26.8" }],
        ["CLICKHOUSE", "clickhouse:25.8-jammy", { engine: "CLICKHOUSE", version: "25.8" }],
        ["CLICKHOUSE", "clickhouse/clickhouse-server:26.3.35-distroless", { engine: "CLICKHOUSE", version: "26.3" }],
    ])("resolves %s client compatibility from the app image", (appType, image, expected) => {
        expect(backupPolicyUtils.databaseSource(appType, image)).toEqual(expected);
    });

    it("rejects physical backup for PostgreSQL before version 17", () => {
        expect(() => backupPolicyUtils.assertKindSupported("POSTGRES_PHYSICAL", "POSTGRESQL", "16")).toThrow(
            "17, 18 or 19",
        );
    });

    it("builds an Organization-scoped immutable artifact key", () => {
        expect(backupPolicyUtils.objectKey("org-a", "policy-a", "run-a")).toBe(
            "organizations/org-a/backup-policies/policy-a/runs/run-a/artifact.data",
        );
    });
});

it.each([
    "postgres",
    "postgres:latest",
    "postgres:custom",
    "postgres:18-custom",
    "postgres@sha256:abc",
    "postgres:18beta2",
    "postgres:18-rc1",
    "ghcr.io/company/database:18",
    "mongo:8",
])("does not guess the database version from %s", (image) => {
    expect(() => backupPolicyUtils.databaseSource("POSTGRES", image)).toThrow();
});

it.each([
    ["clickhouse/clickhouse-server:latest", "pinned version"],
    ["clickhouse/clickhouse-server:head", "pinned version"],
    ["altinity/clickhouse-server:24.8.14", "pinned version"],
    ["clickhouse/clickhouse-server:23.8", "ClickHouse 23.8 is not supported for Backups. Use ClickHouse 24 or newer."],
])("refuses ClickHouse Backups from %s", (image, message) => {
    expect(() => backupPolicyUtils.databaseSource("CLICKHOUSE", image)).toThrow(message);
});

it.each(["mysql:5.7", "mysql:8", "mysql:8.0.39", "mysql:8.4", "mysql:9", "mysql:9.7.2", "mysql:26.7.0"])(
    "accepts the MySQL series the backup runner has a client for, such as %s",
    (image) => {
        expect(() => backupPolicyUtils.databaseSource("MYSQL", image)).not.toThrow();
    },
);

it.each(["mysql:5.6", "mysql:8.1", "mysql:8.2", "mysql:8.3", "mysql:10", "mysql:25.1"])(
    "refuses MySQL Backups from %s, naming the series it can back up",
    (image) => {
        const version = image.slice("mysql:".length);
        expect(() => backupPolicyUtils.databaseSource("MYSQL", image)).toThrow(
            `MySQL ${version} is not supported for Backups. Use MySQL 5.7, 8.0, 8.4, 9 or 26.`,
        );
    },
);

it.each([
    ["MARIADB", "mariadb:13.0.2", "13.0"],
    ["MONGODB", "mongo:9.0.2", "9.0"],
] as const)("accepts the newest %s the backup runner has a client for", (engine, image, version) => {
    expect(backupPolicyUtils.databaseSource(engine, image)).toEqual({ engine, version });
});

it.each([
    ["POSTGRES", "postgres:20", "PostgreSQL 20 is not supported for Backups. Use PostgreSQL 12 to 19."],
    ["MARIADB", "mariadb:14.0", "MariaDB 14.0 is not supported for Backups. Use MariaDB 5 to 13."],
    ["MONGODB", "mongo:10.0", "MongoDB 10.0 is not supported for Backups. Use MongoDB 4 to 9."],
] as const)("refuses %s versions newer than the backup runner's clients", (engine, image, message) => {
    expect(() => backupPolicyUtils.databaseSource(engine, image)).toThrow(message);
});

it("accepts explicit versions with a digest and canonical official repository", () => {
    expect(backupPolicyUtils.databaseSource("POSTGRES", "docker.io/library/postgres:18.2-alpine@sha256:abc")).toEqual({
        engine: "POSTGRESQL",
        version: "18.2",
    });
});

it("restores a Backup into the same database version or a newer one", () => {
    expect(() => backupPolicyUtils.assertRestorableInto("POSTGRESQL", "18.2", "18")).not.toThrow();
    expect(() => backupPolicyUtils.assertRestorableInto("POSTGRESQL", "17", "18")).not.toThrow();
    expect(() => backupPolicyUtils.assertRestorableInto("MARIADB", "11.4", "11.8")).not.toThrow();
    expect(() => backupPolicyUtils.assertRestorableInto("MYSQL", "8.4", "8")).not.toThrow();
    expect(() => backupPolicyUtils.assertRestorableInto("MONGODB", "7.0", "6.0")).toThrow(
        "This Backup is from MongoDB 7.0 and restores into MongoDB 7.0 or newer, not 6.0.",
    );
    expect(() => backupPolicyUtils.assertRestorableInto("MYSQL", "8.4", "8.0")).toThrow("MySQL 8.4 or newer");
    expect(() => backupPolicyUtils.assertRestorableInto("CLICKHOUSE", "26.3", "26.8")).not.toThrow();
    expect(() => backupPolicyUtils.assertRestorableInto("CLICKHOUSE", "26.8", "26.3")).toThrow(
        "ClickHouse 26.8 or newer",
    );
    expect(() => backupPolicyUtils.assertRestorableInto("POSTGRESQL", null, "16")).not.toThrow();
});

describe("a Storage Connection's key in a run", () => {
    const production = { previewSourceAppId: null, environment: { type: "PRODUCTION" } };
    const staging = { previewSourceAppId: null, environment: { type: "STAGING" } };
    const preview = { previewSourceAppId: "app-0", environment: { type: "PRODUCTION" } };
    const own = { name: "Offsite", managed: false, endpoint: "https://s3.example.com", roleArn: null };
    const refusal =
        "The key of Offsite reaches its whole bucket, so only Production Environments back up to it and restore from it. Name a role on the Storage Connection to use it here.";

    it("lets only a Production App that is not a preview hold a bucket's own key (KEY)", () => {
        expect(() => backupPolicyUtils.assertMayHoldStorageKey(own, production)).not.toThrow();
        expect(() => backupPolicyUtils.assertMayHoldStorageKey(own, staging)).toThrow(refusal);
        expect(() => backupPolicyUtils.assertMayHoldStorageKey(own, preview)).toThrow(refusal);
    });

    it.each([
        ["Fastploy Backups", { ...own, managed: true }],
        ["an R2 bucket", { ...own, endpoint: `https://${"a".repeat(32)}.r2.cloudflarestorage.com` }],
        ["Amazon S3", { ...own, endpoint: "https://s3.eu-west-1.amazonaws.com" }],
        ["a bucket with a role", { ...own, roleArn: "arn:minio:iam:::role/fastploy" }],
    ])("lets any Environment use %s, which limits each run's credential", (_name, storage) => {
        expect(() => backupPolicyUtils.assertMayHoldStorageKey(storage, staging)).not.toThrow();
        expect(() => backupPolicyUtils.assertMayHoldStorageKey(storage, preview)).not.toThrow();
    });
});

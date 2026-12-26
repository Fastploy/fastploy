const mocks = vi.hoisted(() => ({
    dataVolume: vi.fn(),
    findDeployment: vi.fn(),
    getApp: vi.fn(),
    managedSpec: vi.fn(),
    runCredentials: vi.fn(),
    sealedBundle: vi.fn(),
    specOf: vi.fn(),
    measured: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            appDeployment: { findFirst: mocks.findDeployment },
            backupVerification: { findFirst: mocks.measured },
        },
    },
}));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: () => "recovery-key" } };
});
vi.mock("../apps/app.service", () => ({ default: { getExtendedForExecution: mocks.getApp } }));
vi.mock("../apps/managed-postgres.utils", () => ({
    managedPostgresSpec: mocks.managedSpec,
    postgresExtensionImages: ({ major, extensions }: { major: number; extensions: string[] }) =>
        extensions.map((name) => `${major}/${name}`),
}));
vi.mock("../deployments/deployment-variables.utils", () => ({
    deliveredVariables: (app: { variables: Record<string, string> }) => ({ variables: app.variables }),
}));
vi.mock("../runtime/sealed-bundle.utils", () => ({ deploymentSealedBundle: mocks.sealedBundle }));
vi.mock("../runtime/volume.service", () => ({ default: { dataVolumeOf: mocks.dataVolume } }));
vi.mock("../runtime/workload-desired.service", () => ({ default: { specOf: mocks.specOf } }));
vi.mock("./backup-storage.service", () => ({ default: { runCredentials: mocks.runCredentials } }));

import { postgresRegistryCopy } from "../apps/postgres-images";
import { ownTlsSpec } from "../apps/public-database.utils";
import type { RuntimeSpec } from "../runtime/runtime-spec.utils";
import databaseVerificationService from "./database-verification.service";
import type { TestRestore } from "./test-restore.utils";

const GIB = 1024 ** 3;
const artifactId = "f7fb0012-702b-4239-888c-3dc2dd25f36e";
const managedImage = `ghcr.io/fastploy/postgres:18.1@sha256:${"b".repeat(64)}`;
const deployed = {
    image: managedImage,
    command: null,
    args: ["-c", "shared_preload_libraries=pg_cron"],
    workingDir: null,
    user: { uid: 999, gid: 999 },
    resources: { cpuLimitMillis: 1000, cpuReservationMillis: 100, memoryLimitBytes: 1024, pidsLimit: null },
    stopSignal: "SIGINT",
    gracePeriodSeconds: 30,
    startup: { exec: ["pg_isready"] },
    readiness: { exec: ["pg_isready"] },
    volumes: [{ name: "data", path: "/var/lib/postgresql" }],
    preStop: { exec: ["psql", "-c", "CHECKPOINT"] },
    imageMounts: null,
};

const PORTS: Record<string, number> = { POSTGRES: 5432, CLICKHOUSE: 8123, MONGODB: 27017, MYSQL: 3306, MARIADB: 3306 };
const app = (appType: string, containerImageSource: string, variables: Record<string, string>) => ({
    id: "app-1",
    appType,
    containerImageSource,
    variables,
    appPorts: [{ port: PORTS[appType], protocol: "TCP" }],
});

/** The last Deployment, whose image runs. */
const ran = (image: string) => ({ id: "deployment-1", postgresMajor: null, image, app: {} });

const databaseTest = (policy: Record<string, unknown> = {}, artifact: Record<string, unknown> = {}) =>
    ({
        id: "verification-1",
        artifactId,
        artifact: {
            id: artifactId,
            kind: "DATABASE_LOGICAL",
            objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
            rawSizeBytes: BigInt(GIB),
            sourceDatabaseName: null,
            postgresExtensions: ["vector"],
            ...artifact,
            run: {
                organizationId: "organization-1",
                policyId: "policy-1",
                policy: {
                    id: "policy-1",
                    appId: "app-1",
                    computeId: "compute-1",
                    environmentId: "environment-1",
                    databaseEngine: "POSTGRESQL",
                    databaseVersion: "18",
                    encryptedRecoveryKey: "encrypted-key",
                    storageConnectionId: "storage-1",
                    ...policy,
                },
            },
        },
    }) as unknown as TestRestore;

const containers = async (test = databaseTest()) => {
    const { main, sidecars } = await databaseVerificationService.containers(test, "throwaway-1");
    const spec = JSON.parse(Buffer.from(main.bundle.files[0].content, "base64").toString("utf8"));
    return { main, spec, database: sidecars[0] as (typeof sidecars)[number] & { spec: Record<string, unknown> } };
};

describe("Test restores of database Backups", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_POSTGRES_IMAGES", `18=ghcr.io/fastploy/postgres:18@sha256:${"c".repeat(64)}`);
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        mocks.getApp.mockResolvedValue(
            app("POSTGRES", managedImage, {
                POSTGRES_DB: "app",
                POSTGRES_USER: "app",
                POSTGRES_PASSWORD: "real-secret",
                POSTGRES_PASSWORD_FILE: "/run/secrets/password",
                TZ: "UTC",
            }),
        );
        mocks.findDeployment.mockResolvedValue({
            id: "deployment-1",
            postgresMajor: 18,
            app: { containerImageSource: managedImage },
        });
        mocks.specOf.mockResolvedValue(deployed);
        mocks.managedSpec.mockImplementation((spec, postgres) => ({ ...spec, extensionsMounted: postgres.extensions }));
        mocks.sealedBundle.mockImplementation((_app, variables) => ({ variables, files: [], registry: null }));
        mocks.dataVolume.mockResolvedValue({
            mountPath: "/var/lib/fp-postgres",
            imageBytes: 50 * GIB,
            allocatedBytes: 10 * GIB,
        });
        mocks.measured.mockResolvedValue(null);
        mocks.runCredentials.mockResolvedValue({
            endpoint: "https://storage.example.com",
            region: "auto",
            bucket: "backups",
            accessKey: "access-key",
            secretKey: "storage-secret",
            usePathStyle: false,
            skipTlsVerify: false,
        });
    });
    afterEach(() => vi.unstubAllEnvs());

    it("needs room for the database it came from, on a Server that mounts a Volume beside a task", async () => {
        await expect(databaseVerificationService.plan(databaseTest())).resolves.toEqual({
            neededBytes: 13 * GIB,
            needs: ["tasks.sidecars", "tasks.sidecarVolumes"],
            postgresImages: [managedImage, "18/vector"],
        });
    });

    it("names the image its Deployment runs by where its copy came from, and none for a database on its own", async () => {
        mocks.specOf.mockResolvedValue({ ...deployed, image: postgresRegistryCopy(managedImage) });
        expect((await databaseVerificationService.plan(databaseTest())).postgresImages).toEqual([
            managedImage,
            "18/vector",
        ]);

        mocks.findDeployment.mockResolvedValue(ran("mysql:8.4"));
        expect((await databaseVerificationService.plan(databaseTest())).postgresImages).toBeUndefined();
    });

    it("restores into a throwaway copy of the database beside the runner, with credentials of its own", async () => {
        const { spec, database } = await containers();

        expect(spec).toMatchObject({
            action: "VERIFY",
            runId: "verification-1",
            artifactId,
            database: { host: "127.0.0.1", port: 5432, name: "fastploy_verify", username: "fastploy_verify" },
            storage: { secretKey: "storage-secret" },
        });
        expect(spec.database.version).toBe("18");
        expect(mocks.runCredentials).toHaveBeenCalledWith(
            expect.objectContaining({ id: "policy-1", organizationId: "organization-1" }),
            "RESTORE",
            "verification-1",
            "app-1",
        );
        expect(database.name).toBe("database");
        expect(database.spec).toMatchObject({ user: null, startup: null, readiness: null, preStop: null });
        expect(database.spec.extensionsMounted).toEqual(expect.arrayContaining(["vector"]));
        expect(database.bundle.variables).toEqual({
            POSTGRES_DB: "fastploy_verify",
            POSTGRES_USER: "fastploy_verify",
            POSTGRES_PASSWORD: spec.database.password,
            TZ: "UTC",
        });
        expect(spec.database.password).not.toBe("real-secret");
    });

    it("keeps the database's data in the throwaway Volume, which the runner watches fill up", async () => {
        const { main, spec, database } = await containers();

        expect(database.spec.volumes).toEqual([
            { volume: "throwaway-1", path: "/var/lib/fp-postgres", readOnly: false, snapshot: null },
        ]);
        expect(main.spec.volumes).toEqual([
            { volume: "throwaway-1", path: spec.volume.path, readOnly: true, snapshot: null },
        ]);
    });

    it("keeps a database without a Volume in the throwaway one too, and MySQL's rows in it once", async () => {
        mocks.dataVolume.mockResolvedValue(null);
        mocks.specOf.mockResolvedValue({ ...deployed, args: null });
        mocks.findDeployment.mockResolvedValue(ran("mysql:8.4"));
        mocks.getApp.mockResolvedValue(
            app("MYSQL", "mysql:8.4", {
                MYSQL_DATABASE: "app",
                MYSQL_USER: "app",
                MYSQL_PASSWORD: "real-secret",
                MYSQL_ROOT_PASSWORD: "root-secret",
            }),
        );

        const { database } = await containers(databaseTest({ databaseEngine: "MYSQL", databaseVersion: "8.4" }));

        expect(database.spec.volumes).toMatchObject([{ volume: "throwaway-1", path: "/var/lib/mysql" }]);
        expect(database.spec.args).toEqual(["--skip-log-bin"]);
    });

    it.each([
        ["MYSQL", "mysql:8.4", ["--skip-log-bin"]],
        // Nothing left is the image's own command.
        ["MARIADB", "mariadb:11.8", null],
    ])("starts a public %s without the certificate only the deployed one gets", async (appType, image, args) => {
        mocks.dataVolume.mockResolvedValue(null);
        mocks.findDeployment.mockResolvedValue(ran(image));
        mocks.getApp.mockResolvedValue(
            app(appType, image, { MYSQL_DATABASE: "app", MYSQL_USER: "app", MYSQL_PASSWORD: "real-secret" }),
        );
        const plain = { ...deployed, args: null, certificate: null } as unknown as RuntimeSpec;
        mocks.specOf.mockResolvedValue(ownTlsSpec(plain, { appType, publicDomain: "db.example.com" }));

        const { database: sidecar } = await containers(
            databaseTest({ databaseEngine: appType, databaseVersion: image.split(":")[1] }),
        );

        expect(sidecar.spec.args).toEqual(args);
        expect(sidecar.spec.certificate).toBeNull();
    });

    it("runs a database on its own image as its Deployment does, at the version its image says", async () => {
        mocks.getApp.mockResolvedValue(
            app("CLICKHOUSE", "clickhouse/clickhouse-server:26.9.1.1", {
                CLICKHOUSE_DB: "app",
                CLICKHOUSE_USER: "app",
                CLICKHOUSE_PASSWORD: "real-secret",
            }),
        );
        mocks.findDeployment.mockResolvedValue(ran("clickhouse/clickhouse-server:26.8.14.3"));

        const { spec, database } = await containers(
            databaseTest({ databaseEngine: "CLICKHOUSE", databaseVersion: "26.8" }),
        );

        expect(mocks.managedSpec).not.toHaveBeenCalled();
        expect(spec).toMatchObject({
            engine: "CLICKHOUSE",
            // Not the image an update names before it runs.
            database: { host: "127.0.0.1", port: 8123, version: "26.8" },
        });
        expect(spec.database.authSource).toBeUndefined();
        expect(database.spec.image).toBe(managedImage);
        expect((database.bundle.variables as unknown as Record<string, string>).CLICKHOUSE_DB).toBeUndefined();
    });

    it("tells the runner which database a MongoDB Backup holds, to restore it into the throwaway one", async () => {
        mocks.getApp.mockResolvedValue(
            app("MONGODB", "mongo:7", {
                MONGO_INITDB_DATABASE: "app",
                MONGO_INITDB_ROOT_USERNAME: "app",
                MONGO_INITDB_ROOT_PASSWORD: "real-secret",
            }),
        );
        mocks.findDeployment.mockResolvedValue(ran("mongo:7"));

        const { spec } = await containers(
            databaseTest({ databaseEngine: "MONGODB", databaseVersion: "7" }, { sourceDatabaseName: "appdata" }),
        );

        expect(spec.database).toMatchObject({
            name: "fastploy_verify",
            sourceName: "appdata",
            authSource: "admin",
        });
    });

    it("refuses while the database was never deployed", async () => {
        mocks.findDeployment.mockResolvedValue(null);

        await expect(databaseVerificationService.plan(databaseTest())).rejects.toThrow(
            "Deploy the database first, then test the Backup.",
        );
    });
});

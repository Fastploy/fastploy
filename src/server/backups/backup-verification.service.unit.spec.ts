const mocks = vi.hoisted(() => ({
    createVerification: vi.fn(),
    decrypt: vi.fn(),
    findArtifact: vi.fn(),
    findDeployment: vi.fn(),
    getApp: vi.fn(),
    managedSpec: vi.fn(),
    runCredentials: vi.fn(),
    sealedBundle: vi.fn(),
    specOf: vi.fn(),
    startOwn: vi.fn(),
    updateVerification: vi.fn(),
    queryRaw: vi.fn(),
    startVolumeTest: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: (fn: (tx: unknown) => unknown) =>
                fn({ $queryRaw: mocks.queryRaw, backupVerification: { create: mocks.createVerification } }),
            appDeployment: { findFirst: mocks.findDeployment },
            backupArtifact: { findFirst: mocks.findArtifact },
            backupVerification: {
                create: mocks.createVerification,
                update: mocks.updateVerification,
                updateMany: mocks.updateVerification,
                findUnique: async () => ({ status: "FAILED", volumeHandle: null }),
            },
        },
    },
}));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: mocks.decrypt } };
});
vi.mock("../apps/app.service", () => ({ default: { getExtendedForExecution: mocks.getApp } }));
vi.mock("../apps/managed-postgres.utils", () => ({ managedPostgresSpec: mocks.managedSpec }));
vi.mock("../deployments/deployment-variables.utils", () => ({
    deliveredVariables: (app: { variables: Record<string, string> }) => ({ variables: app.variables }),
}));
vi.mock("../runtime/sealed-bundle.utils", () => ({ deploymentSealedBundle: mocks.sealedBundle }));
vi.mock("../runtime/task.service", () => ({ default: { startOwn: mocks.startOwn } }));
vi.mock("../runtime/workload-desired.service", () => ({ default: { specOf: mocks.specOf } }));
vi.mock("./backup-storage.service", () => ({ default: { runCredentials: mocks.runCredentials } }));
vi.mock("./volume-verification.service", () => ({ default: { start: mocks.startVolumeTest } }));

import backupVerificationService from "./backup-verification.service";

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

const PORTS: Record<string, number> = { POSTGRES: 5432, CLICKHOUSE: 8123, MONGODB: 27017 };
const app = (appType: string, containerImageSource: string, variables: Record<string, string>) => ({
    id: "app-1",
    appType,
    containerImageSource,
    variables,
    appPorts: [{ port: PORTS[appType], protocol: "TCP" }],
});

const startedTask = () => mocks.startOwn.mock.calls[0][0];
const runnerSpec = () => JSON.parse(Buffer.from(startedTask().main.bundle.files[0].content, "base64").toString("utf8"));

describe("BackupVerificationService", () => {
    const originalImage = process.env.FP_BACKUP_RUNNER_IMAGE;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.FP_BACKUP_RUNNER_IMAGE = `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`;
        mocks.findArtifact.mockResolvedValue({
            id: artifactId,
            kind: "DATABASE_LOGICAL",
            objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
            sizeBytes: null,
            sourceDatabaseName: null,
            postgresExtensions: ["vector"],
            run: {
                policy: {
                    id: "policy-1",
                    appId: "app-1",
                    computeId: "compute-1",
                    environmentId: "environment-1",
                    databaseEngine: "POSTGRESQL",
                    databaseVersion: "18",
                    encryptedRecoveryKey: "encrypted-key",
                    storageConnectionId: "storage-1",
                },
            },
        });
        mocks.getApp.mockResolvedValue(
            app("POSTGRES", managedImage, {
                POSTGRES_DB: "app",
                POSTGRES_USER: "app",
                POSTGRES_PASSWORD: "real-secret",
                POSTGRES_PASSWORD_FILE: "/run/secrets/password",
                TZ: "UTC",
            }),
        );
        mocks.findDeployment.mockResolvedValue({ id: "deployment-1", postgresMajor: 18 });
        mocks.specOf.mockResolvedValue(deployed);
        mocks.managedSpec.mockImplementation((spec, postgres) => ({ ...spec, extensionsMounted: postgres.extensions }));
        mocks.sealedBundle.mockImplementation((_app, variables) => ({ variables, files: [], registry: null }));
        mocks.runCredentials.mockResolvedValue({
            endpoint: "https://storage.example.com",
            region: "auto",
            bucket: "backups",
            accessKey: "access-key",
            secretKey: "storage-secret",
            usePathStyle: false,
            skipTlsVerify: false,
        });
        mocks.startOwn.mockResolvedValue({ id: "task-1" });
        mocks.decrypt.mockReturnValue("recovery-key");
        mocks.createVerification.mockImplementation(async ({ data }) => data);
        mocks.queryRaw.mockResolvedValue([{ deletedAt: null, deletionStatus: null }]);
    });

    afterEach(() => {
        if (originalImage === undefined) delete process.env.FP_BACKUP_RUNNER_IMAGE;
        else process.env.FP_BACKUP_RUNNER_IMAGE = originalImage;
    });

    it("restores into a throwaway copy of the database beside the runner, with credentials of its own", async () => {
        const verification = await backupVerificationService.start("organization-1", artifactId);

        const task = startedTask();
        expect(task).toMatchObject({
            appId: "app-1",
            source: `verify-${verification.id}`,
            placement: "ANY",
            needs: ["tasks.sidecars"],
        });
        const spec = runnerSpec();
        expect(spec).toMatchObject({
            action: "VERIFY",
            runId: verification.id,
            artifactId,
            database: { host: "127.0.0.1", port: 5432, name: "fastploy_verify", username: "fastploy_verify" },
            storage: { secretKey: "storage-secret" },
        });
        expect(spec.database.version).toBe("18");
        expect(mocks.runCredentials).toHaveBeenCalledWith(
            expect.objectContaining({ id: "policy-1", organizationId: "organization-1" }),
            "RESTORE",
            verification.id,
            "app-1",
        );

        const [sidecar] = task.sidecars;
        expect(sidecar.name).toBe("database");
        expect(sidecar.spec).toMatchObject({ user: null, startup: null, readiness: null, preStop: null, volumes: [] });
        expect(sidecar.spec.extensionsMounted).toEqual(expect.arrayContaining(["vector"]));
        expect(sidecar.bundle.variables).toEqual({
            POSTGRES_DB: "fastploy_verify",
            POSTGRES_USER: "fastploy_verify",
            POSTGRES_PASSWORD: spec.database.password,
            TZ: "UTC",
        });
        expect(spec.database.password).not.toBe("real-secret");
        expect(mocks.updateVerification).toHaveBeenCalledWith({
            where: { id: verification.id },
            data: expect.objectContaining({ status: "RUNNING", taskId: "task-1" }),
        });
    });

    it("runs a database on its own image as its Deployment does, at the version its image says", async () => {
        mocks.getApp.mockResolvedValue(
            app("CLICKHOUSE", "clickhouse/clickhouse-server:26.8.14.3", {
                CLICKHOUSE_DB: "app",
                CLICKHOUSE_USER: "app",
                CLICKHOUSE_PASSWORD: "real-secret",
            }),
        );
        mocks.findDeployment.mockResolvedValue({ id: "deployment-1", postgresMajor: null });
        const artifact = await mocks.findArtifact();
        artifact.run.policy = { ...artifact.run.policy, databaseEngine: "CLICKHOUSE", databaseVersion: "26.8" };
        mocks.findArtifact.mockResolvedValueOnce(artifact);

        await backupVerificationService.start("organization-1", artifactId);

        expect(mocks.managedSpec).not.toHaveBeenCalled();
        expect(runnerSpec()).toMatchObject({ engine: "CLICKHOUSE", database: { host: "127.0.0.1", port: 8123 } });
        expect(runnerSpec().database.authSource).toBeUndefined();
        expect(startedTask().sidecars[0].spec.image).toBe(managedImage);
        expect(startedTask().sidecars[0].bundle.variables.CLICKHOUSE_DB).toBeUndefined();
    });

    it("tells the runner which database a MongoDB Backup holds, to restore it into the throwaway one", async () => {
        mocks.getApp.mockResolvedValue(
            app("MONGODB", "mongo:7", {
                MONGO_INITDB_DATABASE: "app",
                MONGO_INITDB_ROOT_USERNAME: "app",
                MONGO_INITDB_ROOT_PASSWORD: "real-secret",
            }),
        );
        mocks.findDeployment.mockResolvedValue({ id: "deployment-1", postgresMajor: null });
        const artifact = await mocks.findArtifact();
        artifact.sourceDatabaseName = "appdata";
        artifact.run.policy = { ...artifact.run.policy, databaseEngine: "MONGODB", databaseVersion: "7" };
        mocks.findArtifact.mockResolvedValueOnce(artifact);

        await backupVerificationService.start("organization-1", artifactId);

        expect(runnerSpec().database).toMatchObject({
            name: "fastploy_verify",
            sourceName: "appdata",
            authSource: "admin",
        });
    });

    it("fails the Test restore, saying why, when the database was never deployed", async () => {
        mocks.findDeployment.mockResolvedValue(null);

        await expect(backupVerificationService.start("organization-1", artifactId)).rejects.toThrow(
            "Deploy the database first, then test the Backup.",
        );
        expect(mocks.startOwn).not.toHaveBeenCalled();
        expect(mocks.updateVerification).toHaveBeenCalledWith({
            where: { id: expect.any(String), status: { in: ["PENDING", "RUNNING"] } },
            data: expect.objectContaining({
                status: "FAILED",
                errorCode: "SCHEDULE_FAILED",
                errorMessage: "Deploy the database first, then test the Backup.",
            }),
        });
    });

    it.each(["PENDING", "RUNNING", "FAILED"])(
        "does not verify a Backup whose deletion is %s, or one of its chain's",
        async (deletionStatus) => {
            mocks.queryRaw.mockResolvedValueOnce([
                { deletedAt: null, deletionStatus: null },
                { deletedAt: null, deletionStatus },
            ]);

            await expect(backupVerificationService.start("organization-1", artifactId)).rejects.toThrow(
                "This Backup is being deleted. Choose another one.",
            );
            const [sql, lockedId] = mocks.queryRaw.mock.calls[0];
            expect(sql.join("?")).toContain("FOR SHARE");
            expect(lockedId).toBe(artifactId);
            expect(mocks.createVerification).not.toHaveBeenCalled();
            expect(mocks.startOwn).not.toHaveBeenCalled();
        },
    );

    it("tests a Volume Backup in a throwaway Volume of its own Volume's Server, with no database", async () => {
        mocks.findArtifact.mockResolvedValueOnce({
            id: artifactId,
            kind: "VOLUME",
            objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
            run: { policy: { id: "policy-1", appId: "app-1", volumeId: "volume-1" } },
        });
        const options = { trigger: "SCHEDULED" as const, scheduleSlot: new Date("2026-12-13T04:30:00Z") };
        mocks.startVolumeTest.mockResolvedValue({ id: "verification-1" });

        await expect(backupVerificationService.start("organization-1", artifactId, options)).resolves.toEqual({
            id: "verification-1",
        });

        expect(mocks.startVolumeTest).toHaveBeenCalledExactlyOnceWith(artifactId, "volume-1", options);
        expect(mocks.getApp).not.toHaveBeenCalled();
        expect(mocks.startOwn).not.toHaveBeenCalled();
        expect(mocks.findArtifact.mock.calls[0][0].where.kind.in).toContain("VOLUME");
    });

    it("fails closed for an Artifact outside the Organization", async () => {
        mocks.findArtifact.mockResolvedValueOnce(null);

        await expect(backupVerificationService.start("organization-2", "artifact-1")).rejects.toThrow(
            "This Backup is no longer available",
        );
        expect(mocks.createVerification).not.toHaveBeenCalled();
    });
});

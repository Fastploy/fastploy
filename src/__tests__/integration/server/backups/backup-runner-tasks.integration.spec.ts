import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DeleteObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { GenericContainer, Network, type StartedNetwork, type StartedTestContainer, Wait } from "testcontainers";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createBucket, objectStorageClient, startObjectStorage, type TestObjectStorage } from "@/__tests__/minio.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import appService from "@/server/apps/app.service";
import backupExecutionService from "@/server/backups/backup-execution.service";
import databaseRestoreService from "@/server/backups/database-restore.service";
import newDatabaseRestoreService from "@/server/backups/new-database-restore.service";
import restoreRunReconcilerService from "@/server/backups/restore-run-reconciler.service";
import { VOLUME_TASK_PATH } from "@/server/backups/volume-backup.service";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import { type AgentTaskRun, taskRunZodModel } from "@/shared/agent-protocol/v1/runtime";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import backupSchedulerService from "@/worker/jobs/backup-scheduler.service";
import backupTasksService from "@/worker/jobs/backup-tasks.service";
import scheduleService from "@/worker/jobs/schedule.service";

const execFileAsync = promisify(execFile);

/** The PostgreSQL images the runner image takes its client tools from (backup-runner/Dockerfile). */
const POSTGRES = {
    18: "postgres:18.7-trixie@sha256:f5cbc081c25690710f3fc6f4c61a7565382bae01ca0d0f2028a53d7926b85a20",
    19: "postgres:19.0-trixie@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e",
} as const;
type Major = keyof typeof POSTGRES;
const BUCKET = "backups";
const GIB = 1024 ** 3;
const ROLE = "arn:minio:iam:::role/fastploy";
const RUNNER = "/usr/local/bin/fastploy-backup-runner";
const PASSWORD = "app-password";

/**
 * Backups, Test restores and restores as tasks of the real backup runner: the control plane starts each as
 * a `task.run`, the FakeAgent opens its sealed spec with its Server's key, and the runner, built from backup-runner/,
 * runs it in a container with the client tools of its database's major against real PostgreSQL 18 and 19 and MinIO
 * with a credential STS limited to the run. Where the Agent's network resolves an App's private name, the databases
 * here carry it as their alias; the storage endpoint the runner reaches is MinIO's on the test network.
 */
describe("database Backups on tasks of the backup runner", () => {
    const ctx = createPrismaTestContext("backup-runner-tasks");
    const db = () => ctx.getDataAccess().client;
    let network: StartedNetwork;
    let minio: TestObjectStorage;
    let endpoint: string;
    let binaries: string;
    const tools = new Map<Major, StartedTestContainer>();
    const started: StartedTestContainer[] = [];
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeAll(async () => {
        binaries = await mkdtemp(path.join(os.tmpdir(), "fastploy-backup-runner-"));
        const build = execFileAsync(
            "go",
            ["build", "-o", path.join(binaries, "runner"), "./cmd/fastploy-backup-runner"],
            {
                cwd: path.join(process.cwd(), "backup-runner"),
                env: {
                    ...process.env,
                    CGO_ENABLED: "0",
                    GOOS: "linux",
                    GOARCH: process.arch === "arm64" ? "arm64" : "amd64",
                },
            },
        );
        network = await new Network().start();
        minio = await startObjectStorage(network);
        endpoint = minio.endpoint.replace("localhost", "127.0.0.1");
        await createBucket(minio, BUCKET, endpoint);
        await build;
        for (const major of [18, 19] as const) tools.set(major, await toolsContainer(major, { network }));
    }, 600_000);
    afterAll(async () => {
        for (const container of [...tools.values(), ...started]) await container.stop().catch(() => undefined);
        await minio?.stop();
        await network?.stop();
        await rm(binaries, { recursive: true, force: true });
        await closeListenConnection();
    });
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "backup-runner-tasks-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "backup-runner-tasks-integration-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    /** A container with the runner and the client tools of one PostgreSQL major, laid out as the runner image has them. */
    async function toolsContainer(major: Major, placement: { network: StartedNetwork } | { besides: string }) {
        const image = new GenericContainer(POSTGRES[major])
            .withCopyFilesToContainer([{ source: path.join(binaries, "runner"), target: RUNNER, mode: 0o755 }])
            .withEntrypoint(["sh", "-c"])
            .withCommand([
                `mkdir -p /tools/postgresql/postgresql-${major} && ln -s /usr/lib/postgresql/${major}/bin /tools/postgresql/postgresql-${major}/bin && exec sleep infinity`,
            ])
            .withLabels(testContainerOwnerLabels());
        const container = await ("network" in placement
            ? image.withNetwork(placement.network)
            : image.withNetworkMode(`container:${placement.besides}`)
        ).start();
        if (!("network" in placement)) started.push(container);
        return container;
    }

    /** A PostgreSQL server of the major, reachable on the test network by the App's private name. */
    async function database(
        major: Major,
        appId: string,
        sql: string,
        credentials: Record<string, string> = { POSTGRES_DB: "app", POSTGRES_USER: "app", POSTGRES_PASSWORD: PASSWORD },
    ) {
        const container = await new GenericContainer(POSTGRES[major])
            .withNetwork(network)
            .withNetworkAliases(ResourceNameUtils.toPrivateDomain(appId))
            .withEnvironment(credentials)
            .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
            .withLabels(testContainerOwnerLabels())
            .start();
        started.push(container);
        await query(container, sql, credentials.POSTGRES_USER, credentials.POSTGRES_DB);
        return container;
    }

    async function query(container: StartedTestContainer, sql: string, user = "app", name = "app") {
        const { output, exitCode } = await container.exec([
            "psql",
            "-U",
            user,
            "-d",
            name,
            "-v",
            "ON_ERROR_STOP=1",
            "-Atc",
            sql,
        ]);
        if (exitCode !== 0) throw new Error(`psql failed: ${output}`);
        return output.trim();
    }

    async function seed() {
        fake = await startFakeAgent({ servers: 1 });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Backups",
            compute.organizationId,
            compute.id,
        );
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId: compute.organizationId,
                name: "MinIO",
                bucketName: BUCKET,
                endpoint,
                region: "us-east-1",
                usePathStyle: true,
                roleArn: ROLE,
                encryptedAccessKeyId: CryptoUtils.encrypt(minio.accessKeyId),
                encryptedSecretKey: CryptoUtils.encrypt(minio.secretAccessKey),
            },
        });
        const app = async (name: string, major: Major, verificationMode: string) => {
            const created = await db().app.create({
                data: {
                    name,
                    appType: "POSTGRES",
                    projectId: project.id,
                    environmentId: environment.id,
                    containerImageSource: POSTGRES[major].split("@")[0],
                    encryptedVariables: EnvVarUtils.encrypt({
                        POSTGRES_DB: "app",
                        POSTGRES_USER: "app",
                        POSTGRES_PASSWORD: PASSWORD,
                    }),
                    appPorts: { create: [{ port: 5432 }] },
                    // It ran, so it holds data to back up.
                    deployments: {
                        create: [{ id: crypto.randomUUID(), status: "APPLIED", forceBuild: false, trigger: "MANUAL" }],
                    },
                },
            });
            const policy = await db().backupPolicy.create({
                data: {
                    organizationId: compute.organizationId,
                    computeId: compute.id,
                    environmentId: environment.id,
                    appId: created.id,
                    storageConnectionId: storage.id,
                    name: `${name} daily`,
                    kind: "DATABASE_LOGICAL",
                    databaseEngine: "POSTGRESQL",
                    databaseVersion: String(major),
                    schedule: "0 3 * * *",
                    maxAttempts: 1,
                    verificationMode,
                    encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
                },
            });
            return { appId: created.id, policyId: policy.id };
        };
        const [server] = fake.servers;
        assert.isDefined(server);
        await serverStorageService.recordReport(server.id, {
            collectedAt: new Date().toISOString(),
            filesystem: {
                kind: "loop",
                device: "/dev/loop0",
                sizeBytes: 100 * GIB,
                usedBytes: 0,
                freeBytes: 100 * GIB,
                reflink: true,
                directIo: true,
            },
            error: null,
            volumes: [],
            orphans: [],
            returned: [],
        });
        return { organizationId: compute.organizationId, server, app, environment };
    }

    /** Delivers the Server's work until it received a `task.run` it had not, and answers it. */
    async function nextTask(server: FakeServer, seen: Set<string>) {
        for (let round = 0; round < 200; round++) {
            await agentWorkService.deliver(server.id);
            const item = server.operations("task.run").find(({ id }) => !seen.has(id));
            if (item) {
                seen.add(item.id);
                const payload = taskRunZodModel.parse(item.payload);
                const { source } = await db().task.findUniqueOrThrow({ where: { id: payload.id } });
                return { item, payload, source };
            }
            await new Promise((resolve) => setImmediate(resolve));
        }
        throw new Error("The Server received no task.run item.");
    }

    /** A bundle sealed to the Server, opened as the Agent opens `sealed.<hash>`. */
    async function opened(server: FakeServer, hash: string) {
        const artifact = await db().sealedArtifact.findUniqueOrThrow({ where: { hash } });
        expect(artifact.serverId).toBe(server.id);
        return JSON.parse(server.identity.open(Buffer.from(artifact.sealed)).toString("utf8")) as {
            variables: { name: string; value: string }[];
            files: { path: string; mode: number; content: string }[];
        };
    }

    /**
     * Runs the task's runner as the Agent runs it: its spec from its sealed bundle at /run/fastploy/spec.json, then the
     * end of its output in the task's result, which the worker records.
     */
    async function runTask(
        server: FakeServer,
        task: { item: { id: string }; payload: AgentTaskRun },
        container?: StartedTestContainer,
    ) {
        const bundle = await opened(server, task.payload.spec.sealed ?? "");
        const [file] = bundle.files;
        expect(file).toMatchObject({ path: "/run/fastploy/spec.json", mode: 0o400 });
        const spec = JSON.parse(Buffer.from(file?.content ?? "", "base64").toString("utf8"));
        expect(spec.storage.sessionToken).toBeTruthy();
        const runner = container ?? tools.get(Number(spec.database.version.split(".")[0]) as Major);
        assert.isDefined(runner);
        await runner.copyContentToContainer([
            {
                content: JSON.stringify({ ...spec, storage: { ...spec.storage, endpoint: "http://minio:9000" } }),
                target: "/run/fastploy/spec.json",
            },
        ]);
        const { output, exitCode } = await runner.exec([
            "sh",
            "-c",
            `${RUNNER} --spec /run/fastploy/spec.json --tools /tools 2>&1`,
        ]);
        await server.sendResult({
            workId: task.item.id,
            attempt: 1,
            state: exitCode === 0 ? "SUCCEEDED" : "FAILED",
            output,
            error: exitCode === 0 ? null : `The command exited with code ${exitCode}.`,
            data: { address: null, exitCode, oomKilled: false, timedOut: false, cancelled: false, fenced: false },
        });
        await backupTasksService.recordEnded(task.payload.id);
        return { spec, output, exitCode };
    }

    async function backUp(server: FakeServer, seen: Set<string>, organizationId: string, policyId: string) {
        const run = await backupExecutionService.startManual(organizationId, policyId);
        const task = await nextTask(server, seen);
        expect(task.source).toBe(`backup-${run.id}-1`);
        expect(task.payload.sidecars).toEqual([]);
        const ran = await runTask(server, task);
        return {
            run: await db().backupRun.findUniqueOrThrow({ where: { id: run.id }, include: { artifact: true } }),
            ...ran,
        };
    }

    it("takes one missed Backup after the database is ready again, even across repeated passes", async () => {
        const { server, app, environment } = await seed();
        const source = await app("restarted", 18, "MANUAL");
        await database(18, source.appId, "CREATE TABLE notes (id int PRIMARY KEY)");
        const policyId = source.policyId;
        await db().backupPolicy.update({
            where: { id: policyId },
            data: { createdAt: new Date(Date.now() - 4 * 86400000) },
        });
        await db().app.update({
            where: { id: source.appId },
            data: { desiredState: "STOPPED", stoppedAt: new Date() },
        });
        vi.spyOn(scheduleService, "scheduleJob").mockImplementation(() => undefined);
        await backupSchedulerService.reconcile();
        expect(await db().backupRun.count({ where: { policyId } })).toBe(0);
        await db().app.update({ where: { id: source.appId }, data: { desiredState: "RUNNING", stoppedAt: null } });
        const row = await db().replica.create({
            data: {
                id: "r-restarted",
                appId: source.appId,
                environmentId: environment.id,
                serverId: server.id,
                ready: false,
            },
        });
        await backupSchedulerService.reconcile();
        expect(await db().backupRun.count({ where: { policyId } })).toBe(0);
        await db().replica.update({ where: { id: row.id }, data: { ready: true, phase: "RUNNING" } });
        await Promise.all([backupSchedulerService.reconcile(), backupSchedulerService.reconcile()]);
        const run = await db().backupRun.findFirstOrThrow({ where: { policyId } });
        expect(run).toMatchObject({ trigger: "SCHEDULED", scheduleSlot: expect.any(Date), status: "RUNNING" });
        const task = await nextTask(server, new Set());
        expect(task.source).toBe(`backup-${run.id}-1`);
        expect((await runTask(server, task)).exitCode).toBe(0);
        await backupSchedulerService.reconcile();
        expect(await db().backupRun.findMany({ where: { policyId }, select: { status: true } })).toEqual([
            { status: "COMPLETED" },
        ]);
    }, 60000);

    it("backs up PostgreSQL 18, and its Test restore restores it into a throwaway database with its extensions", async () => {
        const { organizationId, server, app } = await seed();
        const source = await app("source", 18, "AFTER_BACKUP");
        const container = await database(
            18,
            source.appId,
            "CREATE EXTENSION citext; CREATE TABLE notes (id int PRIMARY KEY, body citext); INSERT INTO notes SELECT n, 'note ' || n FROM generate_series(1, 500) n;",
        );
        await db().appVolume.create({
            data: {
                appId: source.appId,
                containerMountPath: "/var/lib/postgresql",
                size: 1024,
                imageSize: 1024,
                serverId: server.id,
                state: "READY",
            },
        });
        // The Test restore runs the database App's current Deployment beside the runner, with a database of its own.
        const deployment = await db().appDeployment.create({
            data: { id: "deployment-1", appId: source.appId, status: "APPLIED", forceBuild: false, trigger: "MANUAL" },
        });
        vi.spyOn(workloadDesiredService, "specOf").mockResolvedValue({
            image: POSTGRES[18],
            command: null,
            args: null,
            workingDir: null,
            user: { uid: 999, gid: 999 },
            resources: {
                cpuLimitMillis: 1000,
                cpuReservationMillis: 100,
                memoryLimitBytes: 1024 ** 3,
                pidsLimit: null,
            },
            stopSignal: "SIGINT",
            gracePeriodSeconds: 30,
            startup: null,
            readiness: { exec: ["pg_isready"], periodSeconds: 5, timeoutSeconds: 1, failureThreshold: 3 },
            volumes: [{ name: "data", path: "/var/lib/postgresql" }],
            preStop: null,
            imageMounts: null,
        } as never);
        const seen = new Set<string>();

        const { run, output } = await backUp(server, seen, organizationId, source.policyId);

        expect(run, output).toMatchObject({ status: "COMPLETED", errorCode: null });
        expect(run.artifact).toMatchObject({ databaseExtensions: ["citext"], kind: "DATABASE_LOGICAL" });
        expect(run.artifact?.sizeBytes).toBeGreaterThan(BigInt(0));
        expect(await query(container, "SELECT count(*) FROM notes")).toBe("500");

        // After the Backup, its Test restore: first a throwaway Volume with room for the database and 2 GiB beside it,
        // then a task with the throwaway database as its sidecar, whose data goes into that Volume.
        await agentWorkService.deliver(server.id);
        const [image] = server.operations("volume.create");
        assert.isDefined(image);
        const verification = await db().backupVerification.findFirstOrThrow({
            where: { artifactId: run.artifact?.id },
        });
        expect(image.payload).toMatchObject({ volume: verification.volumeHandle });
        expect((image.payload as { sizeBytes: number }).sizeBytes).toBeGreaterThanOrEqual(3 * GIB);
        await server.sendResult({
            workId: image.id,
            attempt: 1,
            state: "SUCCEEDED",
            output: null,
            error: null,
            data: null,
        });
        const verify = await nextTask(server, seen);
        expect(verify.source).toBe(`verify-${verification.id}`);
        expect(workloadDesiredService.specOf).toHaveBeenCalledWith(deployment.id);
        const [sidecar] = verify.payload.sidecars;
        assert.isDefined(sidecar);
        expect(sidecar.spec).toMatchObject({
            user: null,
            readiness: null,
            volumes: [
                { volume: verification.volumeHandle, path: "/var/lib/postgresql", readOnly: false, snapshot: null },
            ],
            image: POSTGRES[18],
        });
        expect(verify.payload.spec.volumes).toEqual([
            { volume: verification.volumeHandle, path: VOLUME_TASK_PATH, readOnly: true, snapshot: null },
        ]);
        const sidecarBundle = await opened(server, sidecar.spec.sealed ?? "");
        const variables = Object.fromEntries(sidecarBundle.variables.map(({ name, value }) => [name, value]));
        expect(variables).toMatchObject({ POSTGRES_DB: "fastploy_verify", POSTGRES_USER: "fastploy_verify" });
        expect(variables.POSTGRES_PASSWORD).not.toBe(PASSWORD);
        const throwaway = await new GenericContainer(sidecar.spec.image)
            .withNetwork(network)
            .withEnvironment(variables)
            .withLabels(testContainerOwnerLabels())
            .start();
        started.push(throwaway);
        // The runner shares the throwaway database's network namespace, as a task's sidecar shares the task's.
        const beside = await toolsContainer(18, { besides: throwaway.getId() });
        await beside.exec(["mkdir", "-p", VOLUME_TASK_PATH]);

        const checked = await runTask(server, verify, beside);

        expect(checked.spec.database).toMatchObject({ host: "127.0.0.1", name: "fastploy_verify" });
        expect(
            await db().backupVerification.findUniqueOrThrow({ where: { id: verification.id } }),
            checked.output,
        ).toMatchObject({ status: "COMPLETED", restoreVerified: true, tableCount: 1, errorCode: null });
        expect(
            await query(throwaway, "SELECT count(*), max(body) FROM notes", "fastploy_verify", "fastploy_verify"),
        ).toBe("500|note 99");
        expect(
            (await db().backupArtifact.findUniqueOrThrow({ where: { id: run.artifact?.id } })).lastVerifiedAt,
        ).not.toBeNull();
    }, 600_000);

    it("restores a PostgreSQL 18 Backup into 18 and into 19, saving each database first, and Undo restore brings it back", async () => {
        const { organizationId, server, app } = await seed();
        const source = await app("source", 18, "MANUAL");
        await database(
            18,
            source.appId,
            "CREATE EXTENSION citext; CREATE TABLE notes (id int PRIMARY KEY, body citext); INSERT INTO notes VALUES (1, 'from the Backup'), (2, 'FROM THE BACKUP');",
        );
        const seen = new Set<string>();
        const { run } = await backUp(server, seen, organizationId, source.policyId);
        expect(run.status).toBe("COMPLETED");

        for (const major of [18, 19] as const) {
            const target = await app(`target-${major}`, major, "MANUAL");
            const container = await database(
                major,
                target.appId,
                "CREATE TABLE notes (id int PRIMARY KEY, body text); INSERT INTO notes VALUES (7, 'before the restore');",
            );

            const restore = await databaseRestoreService.start(organizationId, run.artifact?.id ?? "", target.appId);
            // "Saved before restore": a Backup of the target, before anything of it changes.
            const safety = await nextTask(server, seen);
            expect(safety.source).toBe(`backup-${restore.preRestoreBackupRunId}-1`);
            await runTask(server, safety);
            const restoring = await nextTask(server, seen);
            expect(restoring.source).toBe(`restore-${restore.id}`);
            const restored = await runTask(server, restoring);

            expect(restored.spec.database.version).toBe(String(major === 18 ? "18.7" : "19.0"));
            expect(
                await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } }),
                restored.output,
            ).toMatchObject({
                status: "COMPLETED",
                activeTargetKey: null,
            });
            expect(await query(container, "SELECT string_agg(body, ',' ORDER BY id) FROM notes")).toBe(
                "from the Backup,FROM THE BACKUP",
            );
            // The extension came back with the data: citext compares without case.
            expect(await query(container, "SELECT extname FROM pg_extension WHERE extname = 'citext'")).toBe("citext");
            expect(await query(container, "SELECT count(*) FROM notes WHERE body = 'from the backup'")).toBe("2");

            // Undo restore: the copy saved before it, restored the same way, after saving the database again.
            const undo = await databaseRestoreService.rollback(organizationId, restore.id);
            await runTask(server, await nextTask(server, seen));
            const undone = await runTask(server, await nextTask(server, seen));
            expect(await db().restoreRun.findUniqueOrThrow({ where: { id: undo.id } }), undone.output).toMatchObject({
                status: "COMPLETED",
            });
            expect(await query(container, "SELECT string_agg(body, ',' ORDER BY id) FROM notes")).toBe(
                "before the restore",
            );
        }
    }, 600_000);

    it("restores a database's Backup into a new database it adds and deploys, and changes no other database", async () => {
        vi.stubEnv(
            "FP_POSTGRES_IMAGES",
            `18=ghcr.io/fastploy/postgres:18@sha256:${"1".repeat(64)},19=ghcr.io/fastploy/postgres:19@sha256:${"2".repeat(64)}`,
        );
        const { organizationId, server, app, environment } = await seed();
        const source = await app("shop", 18, "MANUAL");
        const original = await database(
            18,
            source.appId,
            "CREATE TABLE notes (id int PRIMARY KEY, body text); INSERT INTO notes VALUES (1, 'kept'), (2, 'also kept');",
        );
        const seen = new Set<string>();
        const { run } = await backUp(server, seen, organizationId, source.policyId);
        expect(run.status).toBe("COMPLETED");
        await query(original, "INSERT INTO notes VALUES (3, 'written after the Backup')");
        // The new database's Deployment rolls out; the container started below is what it runs.
        vi.spyOn(appService, "buildAndDeploy").mockImplementation(async (appId) => {
            const { id } = await db().appDeployment.create({
                data: { id: crypto.randomUUID(), appId, status: "DEPLOYING", forceBuild: false, trigger: "deploy" },
            });
            return id;
        });

        const started = await newDatabaseRestoreService.start(organizationId, run.artifact?.id ?? "", {
            environment,
            origin: { trigger: "deploy", triggeredBy: "Test" },
        });

        expect(started.name).toBe("shop-restored");
        const added = await db().app.findUniqueOrThrow({ where: { id: started.appId } });
        expect(added).toMatchObject({ appType: "POSTGRES", postgresMajor: 18, environmentId: environment.id });
        const restoreOf = () => db().restoreRun.findUniqueOrThrow({ where: { id: started.id } });
        expect(await restoreOf()).toMatchObject({
            status: "PREPARING",
            intoNewDatabase: true,
            targetAppId: added.id,
            preRestoreBackupRunId: null,
            activeTargetKey: null,
        });
        // Nothing restores until the database runs.
        await restoreRunReconcilerService.reconcile(started.id);
        expect((await restoreOf()).status).toBe("PREPARING");

        const variables = EnvVarUtils.decrypt(added.encryptedVariables);
        const copy = await database(18, added.id, "SELECT 1", {
            POSTGRES_DB: variables.POSTGRES_DB ?? "",
            POSTGRES_USER: variables.POSTGRES_USER ?? "",
            POSTGRES_PASSWORD: variables.POSTGRES_PASSWORD ?? "",
        });
        await db().appDeployment.updateMany({ where: { appId: added.id }, data: { status: "APPLIED" } });
        await restoreRunReconcilerService.reconcile(started.id);
        const restoring = await nextTask(server, seen);
        expect(restoring.source).toBe(`restore-${started.id}`);
        const restored = await runTask(server, restoring);

        expect(await restoreOf(), restored.output).toMatchObject({ status: "COMPLETED", activeTargetKey: null });
        const notes = "SELECT string_agg(body, ',' ORDER BY id) FROM notes";
        expect(await query(copy, notes, variables.POSTGRES_USER, variables.POSTGRES_DB)).toBe("kept,also kept");
        // The database backed up, still running here, has what it had; no other Restore or Backup touched it.
        expect(await query(original, notes)).toBe("kept,also kept,written after the Backup");
        expect(await db().restoreRun.count()).toBe(1);
        expect(await db().backupRun.count({ where: { policyId: source.policyId } })).toBe(1);
    }, 600_000);

    it("fails a Backup the storage does not hold as the runner reported, and deletes what it wrote", async () => {
        const { organizationId, server, app } = await seed();
        const source = await app("source", 18, "MANUAL");
        await database(18, source.appId, "CREATE TABLE notes (id int); INSERT INTO notes VALUES (1);");
        const seen = new Set<string>();
        const run = await backupExecutionService.startManual(organizationId, source.policyId);
        const task = await nextTask(server, seen);
        // What the runner wrote loses a part before the worker reads its result, as a partial dump would.
        const original = backupTasksService.recordEnded.bind(backupTasksService);
        vi.spyOn(backupTasksService, "recordEnded").mockImplementation(async (taskId) => {
            await objectStorageClient(minio, endpoint).send(
                new DeleteObjectCommand({ Bucket: BUCKET, Key: `${run.artifact?.objectKey}.parts` }),
            );
            return original(taskId);
        });

        const { output, exitCode } = await runTask(server, task);

        expect(exitCode, output).toBe(0);
        expect(await db().backupRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
            status: "FAILED",
            errorCode: "RUNNER_RESULT_MISMATCH",
            errorMessage: "Fastploy couldn't confirm the Backup finished. Run it again.",
            activeKey: null,
        });
        const left = await objectStorageClient(minio, endpoint).send(
            new ListObjectsV2Command({
                Bucket: BUCKET,
                Prefix: `organizations/${organizationId}/backup-policies/${source.policyId}/runs/${run.id}/`,
            }),
        );
        expect(left.Contents ?? []).toEqual([]);
    }, 600_000);
});

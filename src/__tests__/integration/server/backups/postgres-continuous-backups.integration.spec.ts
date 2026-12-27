import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { GenericContainer, Network, type StartedNetwork, type StartedTestContainer, Wait } from "testcontainers";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createBucket, objectStorageClient, startObjectStorage, type TestObjectStorage } from "@/__tests__/minio.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import { containerWithVolumes, mountVolume, POSTGRES_IMAGE } from "@/__tests__/volume-image.utils";
import backupExecutionService from "@/server/backups/backup-execution.service";
import backupVerificationService from "@/server/backups/backup-verification.service";
import databaseRestoreService from "@/server/backups/database-restore.service";
import postgresWalStreamService from "@/server/backups/postgres-wal-stream.service";
import { VOLUME_TASK_PATH } from "@/server/backups/volume-backup.service";
import volumeRestoreService, { SAVED_VOLUME_TASK_PATH } from "@/server/backups/volume-restore.service";
import agentWorkService from "@/server/compute/agent-work.service";
import computeCredentialsService from "@/server/compute/compute-credentials.service";
import serverStorageService from "@/server/compute/server-storage.service";
import serverLeaseService from "@/server/runtime/server-lease.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import volumeRelocationService from "@/server/runtime/volume-relocation.service";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1/index";
import { type AgentTaskRun, taskRunZodModel, workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";
import { storageCredentialsZodModel, storageKeyZodModel } from "@/shared/agent-protocol/v1/storage";
import { required } from "@/shared/utils/required.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import backupTasksService from "@/worker/jobs/backup-tasks.service";

const execFileAsync = promisify(execFile);

const BUCKET = "backups";
const ROLE = "arn:minio:iam:::role/fastploy";
const RUNNER = "/usr/local/bin/fastploy-backup-runner";
const PASSWORD = "app-password";
const MIB = 1024 ** 2;
/** The runner image's user, as whom a WAL stream runs, and the database's, who owns its restored files. */
const RUNNER_USER = 65_532;
const POSTGRES_USER = 70;
/** A time as PostgreSQL gives it, in ISO 8601 and UTC. */
const ISO = (value: string) => `to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
/** What the restored rows are, compared with the source's: how many, and a digest of them in order. */
const MANIFEST =
    "SELECT count(*) || ':' || coalesce(md5(string_agg(id || '/' || note, ',' ORDER BY id)), '') FROM ledger";

/** A volume filesystem with room for every restore here. */
function roomyStorage(): StorageReport {
    const sizeBytes = 100 * 1024 ** 3;
    return {
        collectedAt: new Date().toISOString(),
        filesystem: {
            kind: "loop",
            device: "/dev/loop0",
            sizeBytes,
            usedBytes: 0,
            freeBytes: sizeBytes,
            reflink: true,
            directIo: true,
        },
        error: null,
        volumes: [],
        orphans: [],
        returned: [],
    };
}

type Work = { id: string; kind: string; payload: unknown };

/**
 * Continuous PostgreSQL Backups on Fastploy's runtime, against real PostgreSQL 18, the real backup runner
 * and MinIO with per-prefix STS credentials: the control plane places the WAL stream beside the database and seals its
 * spec, and the test does what the Agent does with it, as the FakeAgent cannot run containers: it runs the runner with
 * that spec, its spool and the credential file it writes from the Server's storage credentials document, and rewrites
 * that file when the credential rotates or expires. Base backups and restores run as the Agent runs their tasks, a
 * restore's new image a folder of the runner's container, where the restored database is then started.
 */
describe("Continuous PostgreSQL Backups on the runtime", () => {
    const ctx = createPrismaTestContext("postgres-continuous-backups");
    const db = () => ctx.getDataAccess().client;
    let network: StartedNetwork;
    let minio: TestObjectStorage;
    let endpoint: string;
    let binaries: string;
    const started: StartedTestContainer[] = [];
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeAll(async () => {
        binaries = await mkdtemp(path.join(os.tmpdir(), "fastploy-continuous-runner-"));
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
    }, 600_000);
    afterAll(async () => {
        for (const container of started) await container.stop().catch(() => undefined);
        await minio?.stop();
        await network?.stop();
        await rm(binaries, { recursive: true, force: true });
        await closeListenConnection();
    });
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "postgres-continuous-backups-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "postgres-continuous-backups-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** A container with the runner and PostgreSQL 18's programs, laid out as the runner image has them. */
    async function runnerContainer(volumes = false) {
        const base = volumes ? await containerWithVolumes() : new GenericContainer(POSTGRES_IMAGE);
        const container = await base
            .withNetwork(network)
            .withCopyFilesToContainer([{ source: path.join(binaries, "runner"), target: RUNNER, mode: 0o755 }])
            .withEntrypoint(["sh", "-c"])
            .withCommand([
                "mkdir -p /tools/postgresql/postgresql-18 && ln -s /usr/lib/postgresql/18/bin /tools/postgresql/postgresql-18/bin && exec sleep infinity",
            ])
            .withLabels(testContainerOwnerLabels())
            .start();
        started.push(container);
        return container;
    }

    /**
     * The database, as Fastploy's PostgreSQL template runs it, reachable on the test network by its private name. Its
     * container outlives PostgreSQL, so a restore can stop it cleanly and save its files, as the Server does.
     */
    async function database(appId: string, volume?: { sizeBytes: number; settings: string }) {
        const base = volume ? await containerWithVolumes() : new GenericContainer(POSTGRES_IMAGE);
        const mount = volume ? `${mountVolume(volume.sizeBytes, "/var/lib/postgresql")} && ` : "";
        const container = await base
            .withNetwork(network)
            .withNetworkAliases(ResourceNameUtils.toPrivateDomain(appId))
            .withEnvironment({ POSTGRES_DB: "app", POSTGRES_USER: "app", POSTGRES_PASSWORD: PASSWORD })
            .withEntrypoint(["sh", "-c"])
            .withCommand([
                `trap "exit 0" TERM; ${mount}docker-entrypoint.sh postgres -c wal_level=replica -c summarize_wal=on -c max_wal_senders=10 -c max_replication_slots=10 ${volume?.settings ?? ""} & wait; sleep infinity & wait`,
            ])
            .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
            .withLabels(testContainerOwnerLabels())
            .start();
        started.push(container);
        await sh(container, `echo "host replication all all scram-sha-256" >> "$PGDATA/pg_hba.conf"`);
        await query(container, "SELECT pg_reload_conf()");
        await query(
            container,
            "CREATE TABLE ledger (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(), note text NOT NULL)",
        );
        return container;
    }

    async function sh(container: StartedTestContainer, script: string) {
        const { output, exitCode } = await container.exec(["sh", "-c", script]);
        if (exitCode !== 0) throw new Error(`${script} failed: ${output}`);
        return output.trim();
    }

    const query = (container: StartedTestContainer, sql: string, connection = "-U app -d app") =>
        sh(container, `psql ${connection} -v ON_ERROR_STOP=1 -Atc "${sql.replaceAll('"', '\\"')}"`);

    async function seed(servers = 1) {
        fake = await startFakeAgent({ servers });
        const [server] = fake.servers;
        assert.isDefined(server);
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Databases",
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
        const app = await db().app.create({
            data: {
                name: "ledger",
                appType: "POSTGRES",
                projectId: project.id,
                environmentId: environment.id,
                containerImageSource: POSTGRES_IMAGE.split("@")[0],
                encryptedVariables: EnvVarUtils.encrypt({
                    POSTGRES_DB: "app",
                    POSTGRES_USER: "app",
                    POSTGRES_PASSWORD: PASSWORD,
                }),
                appPorts: { create: [{ port: 5432 }] },
            },
        });
        const volume = await db().appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: "/var/lib/fp-postgres",
                size: 1024,
                imageSize: 1024,
                serverId: server.id,
                state: "READY",
            },
        });
        await db().replica.create({
            data: { id: "r-ledger-1", appId: app.id, environmentId: environment.id, serverId: server.id, ready: true },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId: compute.organizationId,
                computeId: compute.id,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "ledger continuous backups",
                kind: "POSTGRES_PHYSICAL",
                databaseEngine: "POSTGRESQL",
                databaseVersion: "18",
                schedule: "0 3 * * *",
                maxAttempts: 1,
                walUpload: "EVERY_5_SECONDS",
                verificationMode: "MANUAL",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
            },
        });
        return { organizationId: compute.organizationId, computeId: compute.id, server, app, volume, policy };
    }

    /** Delivers the Server's work until it received an item of the kind it had not. */
    async function next(server: FakeServer, kind: AgentWorkItem["kind"], seen: Set<string>): Promise<Work> {
        for (let round = 0; round < 200; round++) {
            await agentWorkService.deliver(server.id);
            const item = server.operations(kind).find(({ id }) => !seen.has(id));
            if (item) {
                seen.add(item.id);
                return item as Work;
            }
            await new Promise((resolve) => setImmediate(resolve));
        }
        throw new Error(`The Server received no ${kind} item.`);
    }

    async function succeed(server: FakeServer, item: Work, data: Parameters<FakeServer["sendResult"]>[0]["data"]) {
        await server.sendResult({ workId: item.id, attempt: 1, state: "SUCCEEDED", output: null, error: null, data });
    }

    /** A bundle sealed to the Server, opened as its Agent opens it, and the runner's spec in it. */
    async function runnerSpec(server: FakeServer, hash: string) {
        const sealed = await db().sealedArtifact.findUniqueOrThrow({ where: { hash } });
        const bundle = JSON.parse(server.identity.open(Buffer.from(sealed.sealed)).toString("utf8")) as {
            files: { path: string; content: string }[];
        };
        const [file] = bundle.files;
        expect(file?.path).toBe("/run/fastploy/spec.json");
        return JSON.parse(Buffer.from(file?.content ?? "", "base64").toString("utf8"));
    }

    /** Runs a task's runner as the Agent runs it, and answers its end, which the worker records. */
    async function runTask(server: FakeServer, item: Work, runner: StartedTestContainer, prepare = "true") {
        const payload = taskRunZodModel.parse(item.payload) as AgentTaskRun;
        const spec = await runnerSpec(server, payload.spec.sealed ?? "");
        await runner.copyContentToContainer([
            {
                content: JSON.stringify({
                    ...spec,
                    storage: { ...spec.storage, endpoint: "http://minio:9000" },
                    physical: spec.physical && {
                        ...spec.physical,
                        parentStorage: spec.physical.parentStorage && {
                            ...spec.physical.parentStorage,
                            endpoint: "http://minio:9000",
                        },
                    },
                }),
                target: "/run/fastploy/spec.json",
            },
        ]);
        const { output, exitCode } = await runner.exec([
            "sh",
            "-c",
            `${prepare} && ${RUNNER} --spec /run/fastploy/spec.json --tools /tools 2>&1`,
        ]);
        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: exitCode === 0 ? "SUCCEEDED" : "FAILED",
            output,
            error: exitCode === 0 ? null : `The command exited with code ${exitCode}.`,
            data: { address: null, exitCode, oomKilled: false, timedOut: false, cancelled: false, fenced: false },
        });
        await backupTasksService.recordEnded(payload.id);
        return { payload, spec, output, exitCode };
    }

    /**
     * The WAL credential of the Server's storage credentials document, minted again with `rotate`, opened and written
     * into the stream's container as the Agent writes it (agent/internal/runtime/walstream.go), by a rename. `expired`
     * writes it with an expiry already past, as the file stands once a credential expired unrenewed.
     */
    async function writeCredential(
        computeId: string,
        server: FakeServer,
        stream: StartedTestContainer,
        options: { rotate?: boolean; expired?: boolean } = {},
    ) {
        await computeCredentialsService.deliver(computeId, { force: options.rotate });
        await agentWorkService.deliver(server.id);
        const document = storageCredentialsZodModel.parse(server.latest("storage.credentials")?.payload);
        const credential = document.credentials.find(({ consumer }) => consumer === "WAL");
        assert.isDefined(credential);
        const key = storageKeyZodModel.parse(
            JSON.parse(server.identity.open(Buffer.from(credential.sealedKey, "base64")).toString()),
        );
        const file = {
            bucket: credential.bucket,
            endpoint: "http://minio:9000",
            region: credential.region,
            pathStyle: credential.pathStyle,
            prefix: credential.prefix,
            accessKeyId: key.accessKeyId,
            secretAccessKey: key.secretAccessKey,
            sessionToken: key.sessionToken ?? "",
            expiresAt: options.expired ? new Date().toISOString() : credential.expiresAt,
        };
        await stream.copyContentToContainer([
            { content: JSON.stringify(file), target: "/run/fastploy/storage/.credential.json", mode: 0o444 },
        ]);
        await sh(stream, "mv /run/fastploy/storage/.credential.json /run/fastploy/storage/credential.json");
        return key.accessKeyId;
    }

    /** The WAL objects of the policy's generation in storage, each with its ETag: what the stream uploaded so far. */
    async function uploaded(walPrefix: string) {
        const listing = await objectStorageClient(minio, endpoint).send(
            new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `${walPrefix}/` }),
        );
        return (listing.Contents ?? []).map(({ Key, ETag }) => `${Key}@${ETag}`).sort();
    }

    /** What the generation's stream last confirmed its archive to hold, undefined until it did. */
    async function confirmation(walPrefix: string) {
        const stored = await objectStorageClient(minio, endpoint)
            .send(new GetObjectCommand({ Bucket: BUCKET, Key: `${walPrefix}/confirmed.json` }))
            .catch(() => undefined);
        const body = await stored?.Body?.transformToString();
        return body ? (JSON.parse(body) as { lsn: string; confirmedAt: string }) : undefined;
    }

    async function waitFor(what: string, check: () => Promise<boolean>, seconds = 60) {
        await expect.poll(check, { message: what, timeout: seconds * 1_000, interval: 250 }).toBe(true);
    }

    /** Waits until the database holds `more` rows beyond what it held, five being written a second. */
    async function rowsWritten(source: StartedTestContainer, more: number) {
        const target = Number(await query(source, "SELECT count(*) FROM ledger")) + more;
        await waitFor(
            `${more} more rows`,
            async () => Number(await query(source, "SELECT count(*) FROM ledger")) >= target,
        );
    }

    /**
     * The Server's snapshot of the database's Volume, at the restore's path for it in the runner's container: the
     * database's files as they stand when `save` runs.
     */
    async function savedVolume(source: StartedTestContainer, runner: StartedTestContainer) {
        const pgdata = await sh(source, 'echo "$PGDATA"');
        const files = (await source.copyArchiveFromContainer(pgdata)) as Readable;
        await sh(runner, `rm -rf ${SAVED_VOLUME_TASK_PATH} && mkdir -p ${SAVED_VOLUME_TASK_PATH}`);
        await runner.copyArchiveToContainer(files, SAVED_VOLUME_TASK_PATH);
        await sh(runner, `mv ${SAVED_VOLUME_TASK_PATH}/${path.basename(pgdata)} ${SAVED_VOLUME_TASK_PATH}/data`);
    }

    /**
     * Restores the database from the Backup through the API's path, as the Server runs it: the new image, the runner
     * recovering the chain into it as root, the Volume saved, and the swap. A restore to the latest data saves the
     * Volume (`save`) before the runner starts, and the runner reads the copy. Then starts the restored database in the
     * runner's container as PostgreSQL's user and answers its rows.
     */
    async function restore(
        context: Awaited<ReturnType<typeof seed>>,
        runner: StartedTestContainer,
        seen: Set<string>,
        artifactId: string,
        options: Parameters<typeof databaseRestoreService.start>[3],
        save: () => Promise<void> = async () => undefined,
    ) {
        const { organizationId, server, app, volume } = context;
        const started = await databaseRestoreService.start(organizationId, artifactId, app.id, options);
        const created = await next(server, "volume.create", seen);
        await succeed(server, created, null);
        const saveVolume = async () => {
            const saved = await next(server, "volume.snapshot", seen);
            expect((saved.payload as { volume: string }).volume).toBe(
                (await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle,
            );
            await save();
            await succeed(server, saved, { sizeBytes: 1024 ** 3, blockedMicroseconds: 1200 });
            await volumeRestoreService.reconcile(started.id);
        };
        const latest = options?.mode === "LATEST";
        if (latest) await saveVolume();
        const task = await next(server, "task.run", seen);
        const ran = await runTask(server, task, runner, `rm -rf ${VOLUME_TASK_PATH} && mkdir -p ${VOLUME_TASK_PATH}`);
        expect(ran.exitCode, ran.output).toBe(0);
        expect(ran.payload.spec.user).toEqual({ uid: 0, gid: 0 });
        expect(ran.spec.physicalRestore).toMatchObject({ ownerUid: POSTGRES_USER, ownerGid: POSTGRES_USER });
        if (!latest) await saveVolume();
        await volumeRestoreService.reconcile(started.id);
        const finished = await db().restoreRun.findUniqueOrThrow({ where: { id: started.id } });
        expect(finished, ran.output).toMatchObject({ status: "COMPLETED", volumePhase: "SWAPPED" });

        return { finished, rows: await restoredRows(runner), output: ran.output };
    }

    /** The rows of the restored database, started as PostgreSQL's user from its files alone. */
    async function restoredRows(runner: StartedTestContainer) {
        const data = `${VOLUME_TASK_PATH}/data`;
        expect(await sh(runner, `stat -c %u:%g ${data} && ls -A ${VOLUME_TASK_PATH}`)).toBe(
            `${POSTGRES_USER}:${POSTGRES_USER}\ndata`,
        );
        await sh(
            runner,
            `mkdir -p /tmp/restored && chown ${POSTGRES_USER}:${POSTGRES_USER} /tmp/restored && setpriv --reuid=${POSTGRES_USER} --regid=${POSTGRES_USER} --clear-groups /usr/lib/postgresql/18/bin/pg_ctl -D ${data} -l /tmp/restored/log -o "-c listen_addresses= -c unix_socket_directories=/tmp/restored" -w start`,
        );
        const connection = "-h /tmp/restored -U app -d app";
        const rows = {
            manifest: await query(runner, MANIFEST, connection),
            last: await query(runner, `SELECT max(id) || '|' || ${ISO("max(at)")} FROM ledger`, connection),
            recovering: await query(runner, "SELECT pg_is_in_recovery()", connection),
        };
        await sh(
            runner,
            `setpriv --reuid=${POSTGRES_USER} --regid=${POSTGRES_USER} --clear-groups /usr/lib/postgresql/18/bin/pg_ctl -D ${data} -m fast -w stop`,
        );
        return rows;
    }

    const atOrAfter = (lsn: string, other: string) => {
        const value = (text: string) => {
            const [high = "0", low = "0"] = text.split("/");
            return BigInt(`0x${high}`) * BigInt(2 ** 32) + BigInt(`0x${low}`);
        };
        return value(lsn) >= value(other);
    };

    type Restored = Awaited<ReturnType<typeof restore>>;

    /** A point to restore to, between two commits: the writes pause around it. Its time, LSN and the rows until it. */
    async function recordPoint(source: StartedTestContainer) {
        await sh(source, "touch /tmp/pause");
        await waitFor("The writes to pause", async () => (await sh(source, "ls /tmp")).includes("paused"));
        const [at = "", lsn = ""] = (
            await query(source, `SELECT ${ISO("now()")} || '|' || pg_current_wal_lsn()`)
        ).split("|");
        const manifest = await query(source, MANIFEST);
        await sh(source, "rm /tmp/pause");
        return { at, lsn, manifest };
    }

    /** Restored to the latest: every row up to seconds before the loss, `last` the source's last row as "id|at". */
    async function expectRestoredToLatest(source: StartedTestContainer, latest: Restored, last: string) {
        const [lastId, lastAt] = last.split("|");
        const [restoredId, restoredAt] = latest.rows.last.split("|");
        const recoveryPointSeconds = (Date.parse(lastAt ?? "") - Date.parse(restoredAt ?? "")) / 1000;
        console.info(
            `[Continuous Backups] Recovery point: ${recoveryPointSeconds.toFixed(1)} s (${Number(lastId) - Number(restoredId)} of ${lastId} rows written after the last upload)`,
        );
        expect(recoveryPointSeconds).toBeLessThan(10);
        expect(latest.rows.recovering).toBe("f");
        expect(latest.rows.manifest.split(":")[0]).toBe(restoredId);
        expect(await query(source, `${MANIFEST} WHERE id <= ${restoredId}`)).toBe(latest.rows.manifest);
        expect(latest.finished.recoveredLsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
    }

    /**
     * The restore started the policy's next WAL generation, which streams once the database runs on the restored data:
     * until then the old stream stays.
     */
    async function expectNextGeneration(
        { server, app, policy }: Awaited<ReturnType<typeof seed>>,
        stream: { id: string },
        objectPrefix: string,
    ) {
        expect(await db().backupPolicy.findUniqueOrThrow({ where: { id: policy.id } })).toMatchObject({
            walGeneration: 2,
        });
        await postgresWalStreamService.reconcile(policy.id);
        expect(await db().replica.findMany({ where: { backupPolicyId: policy.id }, select: { id: true } })).toEqual([
            { id: stream.id },
        ]);
        await db().replica.create({
            data: {
                id: "r-ledger-2",
                appId: app.id,
                environmentId: app.environmentId,
                serverId: server.id,
                ready: true,
            },
        });
        await postgresWalStreamService.reconcile(policy.id);
        const [nextStream, ...others] = await db().replica.findMany({
            where: { backupPolicyId: policy.id },
            include: { sealedArtifact: true },
        });
        expect(others).toEqual([]);
        expect(nextStream?.id).not.toBe(stream.id);
        expect(await runnerSpec(server, nextStream?.sealedArtifact?.hash ?? "")).toMatchObject({
            wal: { generation: 2, objectPrefix },
        });
    }

    /** Restored to a recorded point: exactly the rows the database had then, replayed past its recorded LSN. */
    function expectRestoredToPoint(recorded: Restored, point: Awaited<ReturnType<typeof recordPoint>>) {
        expect(recorded.rows.manifest).toBe(point.manifest);
        expect(atOrAfter(recorded.finished.recoveredLsn ?? "0/0", point.lsn)).toBe(true);
        // PostgreSQL stops at the last commit at or before the target.
        expect(
            new Date(point.at).getTime() - (recorded.finished.recoveredAt?.getTime() ?? Infinity),
        ).toBeGreaterThanOrEqual(0);
    }

    /**
     * The policy's WAL stream placed beside the database and run as the Agent runs it, and the first Backup of its
     * generation, a full one.
     */
    async function streamingWithFullBackup(
        context: Awaited<ReturnType<typeof seed>>,
        runner: StartedTestContainer,
        streamHost: StartedTestContainer,
        seen: Set<string>,
    ) {
        const { organizationId, computeId, server, policy } = context;
        const walPrefix = `organizations/${organizationId}/backup-policies/${policy.id}/runs/wal/1`;

        // The control plane places the stream beside the database, its spec sealed to the Server without a credential.
        await postgresWalStreamService.reconcile(policy.id);
        const stream = await db().replica.findFirstOrThrow({
            where: { backupPolicyId: policy.id, role: "BACKUP" },
            include: { sealedArtifact: true },
        });
        expect(stream).toMatchObject({ serverId: server.id, desiredState: "RUN" });
        await agentWorkService.deliver(server.id);
        const document = workloadsDesiredZodModel.parse(server.latest("workloads.desired")?.payload);
        const placed = document.replicas.find(({ id }) => id === stream.id);
        const sealed = required(stream.sealedArtifact).hash;
        expect(placed).toMatchObject({
            role: "BACKUP",
            walStream: { policy: policy.id },
            spec: { user: { uid: RUNNER_USER, gid: RUNNER_USER }, sealed },
        });
        const spec = await runnerSpec(server, sealed);
        expect(spec).toMatchObject({
            action: "WAL_STREAM",
            wal: { generation: 1, credentialFile: "/run/fastploy/storage/credential.json", uploadIntervalSeconds: 5 },
        });
        expect(spec.storage).toBeUndefined();

        // The Agent's part: the spool, the spec and the credential file, and the runner as the image's user.
        await streamHost.copyContentToContainer([
            { content: JSON.stringify(spec), target: "/run/fastploy/spec.json", mode: 0o444 },
        ]);
        await sh(
            streamHost,
            `mkdir -p /wal/queue /run/fastploy/storage && chown ${RUNNER_USER}:${RUNNER_USER} /wal/queue`,
        );
        const firstKey = await writeCredential(computeId, server, streamHost);
        await sh(
            streamHost,
            `setsid setpriv --reuid=${RUNNER_USER} --regid=${RUNNER_USER} --clear-groups ${RUNNER} --spec /run/fastploy/spec.json --tools /tools > /tmp/stream.log 2>&1 & echo $! > /tmp/stream.pid`,
        );
        await waitFor("The stream's first upload", async () => (await uploaded(walPrefix)).length > 0);
        await db().replica.update({ where: { id: stream.id }, data: { ready: true } });

        // The ready stream's generation has no Backup yet: the worker's pass starts its first, a full one.
        await postgresWalStreamService.tidy();
        const fullTask = await next(server, "task.run", seen);
        const full = await runTask(server, fullTask, runner);
        expect(full.exitCode, full.output).toBe(0);
        expect(full.spec.physical).toMatchObject({ type: "FULL", walSlotName: spec.wal.slotName });
        const fullRun = await db().backupRun.findFirstOrThrow({
            where: { policyId: policy.id },
            include: { artifact: true },
        });
        expect(fullRun).toMatchObject({ status: "COMPLETED", artifact: { walGeneration: 1 } });
        // The next pass finds it, and starts no second one.
        await postgresWalStreamService.tidy();
        expect(await db().backupRun.count({ where: { policyId: policy.id } })).toBe(1);
        await waitFor("The stream's first confirmation", async () => !!(await confirmation(walPrefix)), 120);
        return { stream, spec, firstKey, walPrefix, fullRun };
    }

    /** Rows committed together in a WAL segment of their own, which the database then finishes. */
    /**
     * With summarize_wal on, a checkpoint keeps the WAL its summarizer has not read yet, which on a busy machine is
     * the change just made: a second checkpoint, once the summarizer reached the first, frees it.
     */
    async function checkpointFreeingWal(source: StartedTestContainer) {
        await query(source, "CHECKPOINT");
        const redo = await query(source, "SELECT redo_lsn FROM pg_control_checkpoint()");
        await waitFor(
            "The WAL summarizer at the checkpoint",
            async () =>
                (await query(source, `SELECT summarized_lsn >= '${redo}' FROM pg_get_wal_summarizer_state()`)) === "t",
        );
        await query(source, "CHECKPOINT");
    }

    async function segmentOfRows(source: StartedTestContainer, count: number) {
        for (let row = 0; row < count; row++)
            await query(source, "INSERT INTO ledger (note) VALUES (md5(random()::text))");
        const [segment = "", lastAt = "", manifest = ""] = (
            await query(
                source,
                `SELECT pg_walfile_name(pg_current_wal_lsn()) || '|' || (SELECT ${ISO("max(at)")} FROM ledger) || '|' || (${MANIFEST})`,
            )
        ).split("|");
        await query(source, "SELECT pg_switch_wal()");
        return { segment, lastAt: new Date(lastAt), manifest };
    }

    /**
     * Stores the WAL records again as if the stream had stored them, or the database made their last commit, this much
     * earlier, signed as the stream signs them.
     */
    async function backdateRecords(keys: string[], byMs: number, field: "receivedAt" | "dataUntil" = "receivedAt") {
        const client = objectStorageClient(minio, endpoint);
        for (const Key of keys) {
            const stored = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key }));
            const unsigned = ((await stored.Body?.transformToString()) ?? "")
                .replace(new RegExp(`"${field}":"([^"]+)"`), (_, at: string) => {
                    const earlier = new Date(Date.parse(at) - byMs).toISOString().replace(".000Z", "Z");
                    return `"${field}":"${earlier.replace(/(\.\d*?)0+Z$/, "$1Z")}"`;
                })
                .replace(/"hmacSha256":"[^"]*"/, '"hmacSha256":""');
            const signature = createHmac("sha256", "recovery-key").update(unsigned).digest("hex");
            const Body = unsigned.replace('"hmacSha256":""', `"hmacSha256":"${signature}"`);
            await client.send(new PutObjectCommand({ Bucket: BUCKET, Key, Body }));
        }
    }

    /** Runs a Test restore of the Backup as the Server it is placed on runs it, and answers how it ended. */
    async function testRestore(
        organizationId: string,
        runner: StartedTestContainer,
        seen: Set<string>,
        artifactId: string,
    ) {
        const { id } = await backupVerificationService.start(organizationId, artifactId);
        const { serverId } = await db().backupVerification.findUniqueOrThrow({ where: { id } });
        const server = required(required(fake).servers.find((candidate) => candidate.id === serverId));
        await succeed(server, await next(server, "volume.create", seen), null);
        const { output } = await runTask(
            server,
            await next(server, "task.run", seen),
            runner,
            `rm -rf ${VOLUME_TASK_PATH} && mkdir -p ${VOLUME_TASK_PATH}`,
        );
        return { output, test: await db().backupVerification.findUniqueOrThrow({ where: { id } }) };
    }

    /** The Server stopped answering just now, and everything that watches it confirmed it is gone. */
    async function lose(server: FakeServer) {
        const now = new Date();
        await db().serverLease.upsert({
            where: { serverId: server.id },
            create: { serverId: server.id, renewedAt: now, watchingSince: now, contacts: [], epochs: [] },
            update: { renewedAt: now },
        });
        await db().computeNode.update({ where: { id: server.id }, data: { lostAt: now, lossConfirmedAt: now } });
        await db().agentSession.updateMany({ where: { serverId: server.id }, data: { closedAt: now } });
    }

    it("restores a database whose Server was lost while WAL was missing up to the missing segment, with every commit until then", async () => {
        const context = await seed(2);
        const { organizationId, app, volume } = context;
        const { lost, target } = await twoServers(app.id);
        const source = await database(app.id);
        const runner = await runnerContainer();
        const streamHost = await runnerContainer();
        const seen = new Set<string>();
        const { walPrefix, fullRun } = await streamingWithFullBackup(context, runner, streamHost, seen);
        const backupId = required(fullRun.artifact).id;

        // Three finished segments and one in progress reach the archive.
        const reached = await segmentOfRows(source, 5);
        const missing = await segmentOfRows(source, 5);
        const behind = await segmentOfRows(source, 5);
        await query(source, "INSERT INTO ledger (note) VALUES ('in progress')");
        const recordOf = (segment: string) => `${walPrefix}/${segment}.wal.json`;
        const isPartialBehind = (key: string) => key.endsWith(".partial.wal.json") && key > recordOf(behind.segment);
        await waitFor("The segment in progress behind the finished ones", async () =>
            (await uploaded(walPrefix)).some((object) => isPartialBehind(object.split("@")[0] ?? "")),
        );
        await waitFor("The last finished segment", async () =>
            (await uploaded(walPrefix)).some((object) => object.startsWith(recordOf(behind.segment))),
        );
        // The stream ends, and one segment is not in the archive, nor an earlier upload of it while it was in progress,
        // though the WAL behind it is.
        await sh(streamHost, "kill -9 -$(cat /tmp/stream.pid)");
        const ofMissing = (await uploaded(walPrefix))
            .map((object) => object.split("@")[0] ?? "")
            .filter((key) => key.startsWith(`${walPrefix}/${missing.segment}`));
        expect(ofMissing.length).toBeGreaterThanOrEqual(3);
        await objectStorageClient(minio, endpoint).send(
            new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: ofMissing.map((Key) => ({ Key })) } }),
        );

        // A time in the WAL behind the missing segment is refused before anything starts, with the latest one there is.
        const refused = await databaseRestoreService
            .start(organizationId, backupId, app.id, { mode: "POINT_IN_TIME", targetTime: behind.lastAt })
            .then(
                () => "nothing",
                (error: Error) => error.message,
            );
        const [, latest = ""] = /^The latest time this Backup restores to now is (.+ UTC)\./.exec(refused) ?? [];
        // It names whole seconds, and a row's commit ends just after its time.
        expect(Date.parse(latest), refused).toBeGreaterThanOrEqual(Math.floor(reached.lastAt.getTime() / 1000) * 1000);
        expect(Date.parse(latest), refused).toBeLessThan(missing.lastAt.getTime());
        expect(await db().restoreRun.count()).toBe(0);

        // While the segment may still come, a Test restore passes with what the archive restores.
        const lagging = await testRestore(organizationId, runner, seen, backupId);
        expect(lagging.test, lagging.output).toMatchObject({ status: "COMPLETED", restoreVerified: true });
        expect(lagging.output).toContain(`before segment ${missing.segment}, which the archive does not hold`);
        const isCommitOfReached = (at: Date | null) => {
            expect(at?.getTime()).toBeGreaterThanOrEqual(reached.lastAt.getTime());
            expect(at?.getTime()).toBeLessThan(missing.lastAt.getTime());
        };
        isCommitOfReached(lagging.test.recoveredAt);
        // Once it never comes, the Test restore says what is wrong with the archive.
        const recordsBehind = (await uploaded(walPrefix))
            .map((object) => object.split("@")[0] ?? "")
            .filter((key) => key.endsWith(".wal.json") && key > recordOf(missing.segment));
        await backdateRecords(recordsBehind, 3_600_000);
        const holed = await testRestore(organizationId, runner, seen, backupId);
        expect(holed.test, holed.output).toMatchObject({ status: "FAILED", errorCode: "WAL_ARCHIVE_HOLE" });
        expect(holed.test.errorMessage).toContain("WAL is missing from this database's archive");

        // The Server is lost, and the missing segment with it.
        await lose(lost);
        const options = await volumeRelocationService.optionsFor(organizationId, app.id);
        expect(options).toMatchObject({ refusal: null, volumes: [{ source: "CONTINUOUS" }] });
        isCommitOfReached(options.dataUpTo);
        const { id: recoveryId } = await volumeRelocationService.restore(organizationId, app.id, {
            targetServerId: target.id,
        });
        const restoring = await db().restoreRun.findFirstOrThrow({ where: { recoveryId } });
        await succeed(target, await next(target, "volume.create", seen), null);
        const ran = await runTask(
            target,
            await next(target, "task.run", seen),
            runner,
            `rm -rf ${VOLUME_TASK_PATH} && mkdir -p ${VOLUME_TASK_PATH}`,
        );
        expect(ran.exitCode, ran.output).toBe(0);
        await volumeRestoreService.reconcile(restoring.id);
        await volumeRelocationService.reconcileOpen();

        // Every commit until the missing segment is back, none behind it, and the recovery says up to when.
        const rows = await restoredRows(runner);
        expect(rows.manifest).toBe(reached.manifest);
        expect(rows.recovering).toBe("f");
        const recovery = await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recoveryId } });
        isCommitOfReached(recovery.lastCommitAt);
        const restored = await db().restoreRun.findUniqueOrThrow({ where: { id: restoring.id } });
        expect(restored).toMatchObject({ status: "COMPLETED", volumePhase: "SWAPPED", stoppedLsn: null });
        expect(restored.recoveredAt).toEqual(recovery.lastCommitAt);
        expect(await query(source, `SELECT pg_walfile_name('${restored.recoveredLsn}')`)).toBe(reached.segment);
        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            serverId: target.id,
            handle: restored.replacementHandle,
        });
    }, 900_000);

    /** Two Servers that can take the database from each other, the first its home. */
    async function twoServers(appId: string) {
        const [lost, target] = required(fake).servers;
        assert.isDefined(lost);
        assert.isDefined(target);
        for (const [index, server] of [lost, target].entries()) {
            await db().computeNode.update({
                where: { id: server.id },
                data: { roles: ["general", "database"], meshAddress: `10.192.38.${index + 4}/24`, schedulable: true },
            });
            await serverStorageService.recordReport(server.id, roomyStorage());
        }
        await db().workloadOwnership.create({
            data: { workload: `postgres:${appId}`, serverId: lost.id, epoch: 1, since: new Date() },
        });
        return { lost, target };
    }

    /** The database is relocated by itself to the Server that confirmed the loss. */
    async function relocate(lost: FakeServer, target: FakeServer) {
        await db().computeNode.update({ where: { id: lost.id }, data: { netTakeover: [target.id] } });
        // When it may is the lease rule's, which has its own specs.
        const verdict = vi
            .spyOn(serverLeaseService, "verdictAndMoveAt")
            .mockResolvedValue({ verdict: { decision: "move" }, moveAt: new Date() } as never);
        onTestFinished(() => verdict.mockRestore());
        const { renewedAt } = await db().serverLease.findUniqueOrThrow({ where: { serverId: lost.id } });
        const waits = await volumeRelocationService.relocateLost([
            {
                id: lost.id,
                name: "fake-server-1",
                lostAt: renewedAt,
                signals: { noSession: true, noHandshake: true, outsideProbeFails: true },
                disturbed: false,
                observingSince: new Date(renewedAt.getTime() - 3_600_000),
            },
        ]);
        expect([...waits]).toEqual([]);
    }

    it.each([
        ["by itself", relocate],
        [
            "by a person",
            async (_lost: FakeServer, { id }: FakeServer, organizationId: string, appId: string) => {
                await volumeRelocationService.restore(organizationId, appId, { targetServerId: id });
            },
        ],
    ] as const)(
        "brings a database whose Volume was nearly full back on another Server, restored %s",
        async (_by, restoreElsewhere) => {
            const context = await seed(2);
            const { organizationId, app, volume, policy } = context;
            const { lost, target } = await twoServers(app.id);
            const source = await database(app.id, {
                sizeBytes: volume.size * MIB,
                settings: "-c max_wal_size=96MB -c min_wal_size=32MB -c autovacuum=off",
            });
            // Text no page compresses, though a Backup does.
            await query(
                source,
                "CREATE TABLE filler (id int PRIMARY KEY, n int NOT NULL DEFAULT 0, body text NOT NULL) WITH (fillfactor = 75)",
            );
            await query(
                source,
                "INSERT INTO filler (id, body) SELECT id, repeat(md5(id::text), 25) FROM generate_series(1, 480000) id",
            );
            await query(source, "VACUUM FREEZE filler");
            const runner = await runnerContainer(true);
            const streamHost = await runnerContainer();
            const seen = new Set<string>();
            const { walPrefix } = await streamingWithFullBackup(context, runner, streamHost, seen);
            // The WAL of each tenth reaches the archive before the next, so the database's own never fills its Volume.
            const changeAFifth = async (part: number) => {
                let last: Awaited<ReturnType<typeof segmentOfRows>> | undefined;
                for (const tenth of [2 * part, 2 * part + 1]) {
                    await query(source, `UPDATE filler SET n = n + 1 WHERE id / 48000 = ${tenth}`);
                    const written = await segmentOfRows(source, 1);
                    await waitFor("The WAL of a change", async () =>
                        (await uploaded(walPrefix)).some((object) =>
                            object.startsWith(`${walPrefix}/${written.segment}.wal.json`),
                        ),
                    );
                    await checkpointFreeingWal(source);
                    await query(source, "VACUUM filler");
                    last = await segmentOfRows(source, 1);
                }
                return required(last);
            };
            for (const part of [0, 1, 2]) {
                await changeAFifth(part);
                await backupExecutionService.startManual(organizationId, policy.id);
                const incremental = await runTask(lost, await next(lost, "task.run", seen), runner);
                expect(incremental.exitCode, incremental.output).toBe(0);
                expect(incremental.spec.physical).toMatchObject({ type: "INCREMENTAL" });
            }
            const last = await changeAFifth(3);
            await waitFor("The last segment", async () =>
                (await uploaded(walPrefix)).some((object) =>
                    object.startsWith(`${walPrefix}/${last.segment}.wal.json`),
                ),
            );
            await sh(streamHost, "kill -9 -$(cat /tmp/stream.pid)");
            const used = Number.parseInt(await sh(source, "df --output=pcent /var/lib/postgresql | tail -1"), 10);
            expect(used).toBeGreaterThanOrEqual(80);

            await lose(lost);
            await restoreElsewhere(lost, target, organizationId, app.id);
            const restoring = await db().restoreRun.findFirstOrThrow({ where: { recoveryId: { not: null } } });
            const created = await next(target, "volume.create", seen);
            const { sizeBytes } = created.payload as { sizeBytes: number };
            await succeed(target, created, null);
            const ran = await runTask(
                target,
                await next(target, "task.run", seen),
                runner,
                mountVolume(sizeBytes, VOLUME_TASK_PATH),
            );
            expect(ran.exitCode, ran.output).toBe(0);
            await volumeRestoreService.reconcile(restoring.id);
            await volumeRelocationService.reconcileOpen();

            const rows = await restoredRows(runner);
            expect(rows.manifest).toBe(last.manifest);
            // The Volume keeps the room its restore took, and the App's events say so.
            expect(sizeBytes).toBeGreaterThan(volume.size * MIB);
            expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
                serverId: target.id,
                size: volume.size,
                imageSize: sizeBytes / MIB,
            });
            const event = await db().appEvent.findFirstOrThrow({ where: { reason: "RESTORED_ELSEWHERE" } });
            expect(event.message).toMatch(/The Volume at \/var\/lib\/fp-postgres takes 1\.\d+ GB instead of 1 GB/);
        },
        900_000,
    );

    it("relocates an idle database by itself, whose stream went on confirming that nothing was missing", async () => {
        const context = await seed(2);
        const { organizationId, app, volume, policy } = context;
        const { lost, target } = await twoServers(app.id);
        const source = await database(app.id);
        const runner = await runnerContainer();
        const streamHost = await runnerContainer();
        const seen = new Set<string>();
        const { walPrefix, fullRun } = await streamingWithFullBackup(context, runner, streamHost, seen);
        await query(source, "INSERT INTO ledger (note) VALUES ('the last write')");
        const manifest = await query(source, MANIFEST);

        // The database writes nothing more. Its stream confirms the archive again and again, in one object.
        const flushed = () => query(source, "SELECT pg_current_wal_flush_lsn()");
        const wholeAt = async () => {
            const confirmed = await confirmation(walPrefix);
            return confirmed && atOrAfter(confirmed.lsn, await flushed()) ? confirmed.confirmedAt : undefined;
        };
        await waitFor("A confirmation of the last write", async () => !!(await wholeAt()), 180);
        const first = await wholeAt();
        await waitFor("A later confirmation", async () => ![undefined, first].includes(await wholeAt()), 180);
        const idle = await uploaded(walPrefix);
        expect(idle.filter((object) => object.includes("/confirmed.json@"))).toHaveLength(1);

        // Its last commit, and the Backup, are an hour old when its Server is lost.
        await sh(streamHost, "kill -9 -$(cat /tmp/stream.pid)");
        const HOUR = 3_600_000;
        const keys = idle.map((object) => object.split("@")[0] ?? "").filter((key) => key.endsWith(".wal.json"));
        await backdateRecords(keys, HOUR, "dataUntil");
        const earlier = (at: Date | null) => new Date(required(at).getTime() - HOUR);
        await db().backupRun.update({
            where: { id: fullRun.id },
            data: {
                startedAt: earlier(fullRun.startedAt),
                artifact: { update: { completedAt: earlier(required(fullRun.artifact).completedAt) } },
            },
        });
        const confirmedAt = new Date(required(await confirmation(walPrefix)).confirmedAt);
        await lose(lost);
        await relocate(lost, target);

        const recovery = await db().serverLossRecovery.findFirstOrThrow({ where: { appId: app.id } });
        expect(recovery).toMatchObject({ kind: "AUTOMATIC", phase: "RESTORING" });
        // Counted back from the storage's own time of the confirmation, in whole seconds, by the 20 seconds its upload
        // may take: no later than the database was asked, and not much earlier.
        const countedBack = confirmedAt.getTime() - required(recovery.dataUpTo).getTime();
        expect(countedBack).toBeGreaterThan(-2_000);
        expect(countedBack).toBeLessThan(25_000);
        const offered = await volumeRelocationService.optionsFor(organizationId, app.id);
        expect(offered).toMatchObject({ dataUpTo: expect.any(Date), lastCommitAt: expect.any(Date) });
        expect(Math.abs(Number(offered?.dataUpTo) - Number(recovery.dataUpTo))).toBeLessThan(2_000);
        const restoring = await db().restoreRun.findFirstOrThrow({ where: { recoveryId: recovery.id } });
        await succeed(target, await next(target, "volume.create", seen), null);
        const prepare = `rm -rf ${VOLUME_TASK_PATH} && mkdir -p ${VOLUME_TASK_PATH}`;
        const ran = await runTask(target, await next(target, "task.run", seen), runner, prepare);
        expect(ran.exitCode, ran.output).toBe(0);
        await volumeRestoreService.reconcile(restoring.id);
        await volumeRelocationService.reconcileOpen();

        // Every row is back, and the recovery says apart when the last one was written and until when none is missing.
        expect((await restoredRows(runner)).manifest).toBe(manifest);
        const restored = await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recovery.id } });
        expect(restored.completeUntil).toEqual(confirmedAt);
        expect(required(restored.lastCommitAt) < confirmedAt).toBe(true);
        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            serverId: target.id,
        });
        expect((await db().backupPolicy.findUniqueOrThrow({ where: { id: policy.id } })).walGeneration).toBe(2);
    }, 900_000);

    it("streams WAL through a rotated and an expired credential with no gap, and restores to a recorded point and to the latest seconds", async () => {
        const context = await seed();
        const { organizationId, computeId, server, app, policy } = context;
        const source = await database(app.id);
        const runner = await runnerContainer();
        const streamHost = await runnerContainer();
        const seen = new Set<string>();
        const { stream, spec, firstKey, walPrefix, fullRun } = await streamingWithFullBackup(
            context,
            runner,
            streamHost,
            seen,
        );

        // The database writes five rows a second from here on.
        await sh(
            source,
            `setsid sh -c 'while [ ! -f /tmp/stop ]; do if [ -f /tmp/pause ]; then touch /tmp/paused; else rm -f /tmp/paused; psql -U app -d app -qc "INSERT INTO ledger (note) VALUES (md5(random()::text))"; fi; sleep 0.2; done; touch /tmp/stopped' > /dev/null 2>&1 &`,
        );
        await rowsWritten(source, 30);

        // The credential rotates: the stream reads the new one from its file, without a restart.
        const beforeRotation = await uploaded(walPrefix);
        const secondKey = await writeCredential(computeId, server, streamHost, { rotate: true });
        expect(secondKey).not.toBe(firstKey);
        await waitFor("An upload with the rotated credential", async () => {
            const now = await uploaded(walPrefix);
            return now.some((object) => !beforeRotation.includes(object));
        });

        // An incremental Backup of the same generation, on top of the full one.
        const incrementalRun = await backupExecutionService.startManual(organizationId, policy.id);
        const incremental = await runTask(server, await next(server, "task.run", seen), runner);
        expect(incremental.exitCode, incremental.output).toBe(0);
        const tip = await db().backupArtifact.findUniqueOrThrow({ where: { runId: incrementalRun.id } });
        expect(tip).toMatchObject({ kind: "POSTGRES_PHYSICAL_INCREMENTAL", walGeneration: 1 });
        expect(incremental.spec.physical).toMatchObject({
            type: "INCREMENTAL",
            parentArtifactId: required(fullRun.artifact).id,
        });

        // A point to restore to, after commits the restore replays on top of the incremental Backup: the writes pause
        // around it, so it falls between two commits.
        await rowsWritten(source, 5);
        const point = await recordPoint(source);
        await rowsWritten(source, 20);

        // The credential expires and the control plane is away: the WAL waits in the spool, nothing is uploaded.
        await writeCredential(computeId, server, streamHost, { expired: true });
        await waitFor("The uploads to pause", async () =>
            (await sh(streamHost, "cat /tmp/stream.log")).includes("WAL uploads paused"),
        );
        const beforeExpiry = await uploaded(walPrefix);
        await rowsWritten(source, 50);
        expect(await uploaded(walPrefix)).toEqual(beforeExpiry);
        expect(await sh(streamHost, "ls /wal/queue/1")).toMatch(/[0-9A-F]{24}\.partial/);
        expect(await sh(streamHost, "cat /tmp/stream.log")).toContain("WAL uploads paused");

        // A fresh credential arrives: the spool goes up.
        await writeCredential(computeId, server, streamHost, { rotate: true });
        await waitFor("The upload after a fresh credential", async () => {
            const now = await uploaded(walPrefix);
            return now.some((object) => !beforeExpiry.includes(object));
        });
        // The Server is lost at any moment of the stream's 5-second upload interval: the stream, its pg_receivewal and
        // the writes end at once, with no last upload.
        await rowsWritten(source, 30 + Math.floor(Math.random() * 25));
        await sh(streamHost, "kill -9 -$(cat /tmp/stream.pid)");
        await sh(source, "touch /tmp/stop");
        await waitFor("The writes to stop", async () => (await sh(source, "ls /tmp")).includes("stopped"));
        const sourceManifest = await query(source, MANIFEST);
        const last = await query(source, `SELECT max(id) || '|' || ${ISO("max(at)")} FROM ledger`);

        // Restored to the latest: every row up to seconds before the loss, with no gap where the credential rotated
        // or expired. The database never shut down, so where it stopped is unknown and the restore says so.
        const latest = await restore(context, runner, seen, tip.id, { mode: "LATEST" }, () =>
            savedVolume(source, runner),
        );
        await expectRestoredToLatest(source, latest, last);
        expect(latest.output).toContain(
            "did not shut down cleanly, so it is restored to the newest WAL in its archive",
        );
        expect(latest.output).toContain(
            `restored to the newest WAL in the archive: WAL ${latest.finished.recoveredLsn}`,
        );
        expect(latest.finished.stoppedLsn).toBeNull();
        expect(sourceManifest).not.toBe("");
        await expectNextGeneration(context, stream, spec.wal.objectPrefix);

        const recorded = await restore(context, runner, seen, tip.id, {
            mode: "POINT_IN_TIME",
            targetTime: new Date(point.at),
        });
        expectRestoredToPoint(recorded, point);
    }, 900_000);

    it("restores a running database to its latest data with every commit until the restore stopped it", async () => {
        const context = await seed();
        const source = await database(context.app.id);
        const runner = await runnerContainer();
        const streamHost = await runnerContainer();
        const seen = new Set<string>();
        const { fullRun } = await streamingWithFullBackup(context, runner, streamHost, seen);

        // A client writes ten rows a second and notes each commit the database confirmed, through the restore.
        await sh(
            source,
            `setsid sh -c 'while [ ! -f /tmp/stop ]; do psql -U app -d app -Atqc "INSERT INTO ledger (note) VALUES (md5(random()::text)) RETURNING id" >> /tmp/committed 2>/dev/null; sleep 0.1; done' > /dev/null 2>&1 &`,
        );
        await rowsWritten(source, 30);

        // The restore stops the database cleanly while the client writes, and saves its Volume.
        const stopAndSave = async () => {
            await sh(source, 'gosu postgres pg_ctl stop -D "$PGDATA" -m fast -w');
            await savedVolume(source, runner);
        };
        const latest = await restore(
            context,
            runner,
            seen,
            required(fullRun.artifact).id,
            { mode: "LATEST" },
            stopAndSave,
        );
        await sh(source, "touch /tmp/stop");
        const committed = (await sh(source, "cat /tmp/committed")).split("\n").map(Number);
        const lastCommitted = Math.max(...committed);

        // Every commit the client saw is restored, the last one included: one client's rows come back in order.
        expect(Number(latest.rows.manifest.split(":")[0])).toBeGreaterThanOrEqual(committed.length);
        expect(Number(latest.rows.last.split("|")[0])).toBeGreaterThanOrEqual(lastCommitted);
        expect(latest.finished).toMatchObject({ stoppedLsn: expect.stringMatching(/^[0-9A-F]+\/[0-9A-F]+$/) });
        expect(atOrAfter(latest.finished.recoveredLsn ?? "0/0", latest.finished.stoppedLsn ?? "")).toBe(true);
        expect(latest.output).toContain(`the database stopped at WAL ${latest.finished.stoppedLsn}`);
        expect(latest.output).toContain(`restored to where the database stopped: WAL ${latest.finished.recoveredLsn}`);
    }, 900_000);
});

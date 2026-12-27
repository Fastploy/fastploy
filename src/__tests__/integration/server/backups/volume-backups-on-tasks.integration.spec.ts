import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { extract } from "tar";
import { Network, type StartedNetwork, type StartedTestContainer } from "testcontainers";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createBucket, objectStorageClient, startObjectStorage, type TestObjectStorage } from "@/__tests__/minio.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import { containerWithVolumes, mountVolume } from "@/__tests__/volume-image.utils";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import appDeletionService from "@/server/apps/app-deletion.service";
import backupOperationCancellationService from "@/server/backups/backup-operation-cancellation.service";
import backupVerificationService from "@/server/backups/backup-verification.service";
import volumeBackupService from "@/server/backups/volume-backup.service";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import volumeService from "@/server/runtime/volume.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import volumeRelocationService from "@/server/runtime/volume-relocation.service";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1/index";
import { type AgentTaskRun, taskRunZodModel } from "@/shared/agent-protocol/v1/runtime";
import { required } from "@/shared/utils/required.utils";
import backupTasksService from "@/worker/jobs/backup-tasks.service";

const execFileAsync = promisify(execFile);

const BUCKET = "backups";
const ROLE = "arn:minio:iam:::role/fastploy";
const RUNNER = "/usr/local/bin/fastploy-backup-runner";
/** Where a Volume's task finds its snapshot or new Volume (volume-backup.service.ts). */
const VOLUME_PATH = "/fastploy/volume";

type Work = { id: string; kind: string; payload: unknown };

/** A storage report of the Server's volume filesystem listing these images, as its Agent sends it. */
function storageReport(handles: string[]): StorageReport {
    return {
        collectedAt: new Date().toISOString(),
        filesystem: {
            kind: "loop",
            device: "/dev/loop0",
            sizeBytes: 100 * 1024 ** 3,
            usedBytes: 0,
            freeBytes: 100 * 1024 ** 3,
            reflink: true,
            directIo: true,
        },
        error: null,
        volumes: handles.map((id) => ({
            id,
            sizeBytes: 1024 ** 3,
            allocatedBytes: 1024 ** 3,
            snapshots: 0,
            mounted: false,
        })),
        orphans: [],
        returned: [],
    } as StorageReport;
}

/**
 * Volume Backups and Volume restores on tasks of the real backup runner: the control plane snapshots the
 * Volume through the FakeAgent, starts the runner's task with the snapshot bound, and reads the Backup back from MinIO
 * with its own key; a restore makes a new image, writes it by the runner, saves the Volume and swaps its image in one
 * transaction. The runner runs in a container whose directory stands in for the bound snapshot or the new image.
 */
describe("Volume Backups on tasks of the backup runner", () => {
    const ctx = createPrismaTestContext("volume-backups-on-tasks");
    const db = () => ctx.getDataAccess().client;
    let network: StartedNetwork;
    let minio: TestObjectStorage;
    let endpoint: string;
    let binaries: string;
    let runner: StartedTestContainer;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeAll(async () => {
        binaries = await mkdtemp(path.join(os.tmpdir(), "fastploy-volume-runner-"));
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
        runner = await (await containerWithVolumes())
            .withNetwork(network)
            .withCopyFilesToContainer([{ source: path.join(binaries, "runner"), target: RUNNER, mode: 0o755 }])
            .withEntrypoint(["sh", "-c"])
            .withCommand(["exec sleep infinity"])
            .withLabels(testContainerOwnerLabels())
            .start();
    }, 600_000);
    afterAll(async () => {
        await runner?.stop().catch(() => undefined);
        await minio?.stop();
        await network?.stop();
        await rm(binaries, { recursive: true, force: true });
        await closeListenConnection();
    });
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "volume-backups-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "volume-backups-integration-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    /** An App with a Volume made on the last of `servers` Servers, and its Volume Backup schedule to MinIO. */
    async function seed(servers = 1) {
        fake = await startFakeAgent({ servers });
        const server = fake.servers.at(-1);
        assert.isDefined(server);
        for (const { id } of fake.servers) await serverStorageService.recordReport(id, storageReport([]));
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Volumes",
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
            data: { name: "notes", projectId: project.id, environmentId: environment.id },
        });
        const volume = await db().appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: "/data",
                size: 1024,
                imageSize: 1024,
                serverId: server.id,
                state: "READY",
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId: compute.organizationId,
                computeId: compute.id,
                environmentId: environment.id,
                appId: app.id,
                volumeId: volume.id,
                storageConnectionId: storage.id,
                name: "notes /data daily",
                kind: "VOLUME",
                schedule: "30 3 * * *",
                maxAttempts: 1,
                verificationMode: "SCHEDULED",
                verificationSchedule: "30 4 * * 0",
                retentionMode: "TIME",
                retentionCount: null,
                retentionDays: 7,
                encryptedRecoveryKey: CryptoUtils.encrypt("volume-recovery-key"),
            },
        });
        return { organizationId: compute.organizationId, server, volume, policy, app };
    }

    /** Delivers the Server's work until it received an item of the kind it had not, and answers it. */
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

    async function succeed(
        server: FakeServer,
        item: Work,
        data: Parameters<FakeServer["sendResult"]>[0]["data"] = null,
    ) {
        await server.sendResult({ workId: item.id, attempt: 1, state: "SUCCEEDED", output: null, error: null, data });
    }

    /** The Agent took the snapshot it was asked for. */
    async function snapshotTaken(server: FakeServer, seen: Set<string>) {
        const item = await next(server, "volume.snapshot", seen);
        await succeed(server, item, { sizeBytes: 1024 ** 3, blockedMicroseconds: 4210 });
        return item.payload as { volume: string; snapshot: string };
    }

    /** Runs the task's runner as the Agent would, its directory standing in for the volume the task binds. */
    async function runTask(server: FakeServer, item: Work, prepare: string) {
        const payload = taskRunZodModel.parse(item.payload) as AgentTaskRun;
        const sealed = await db().sealedArtifact.findUniqueOrThrow({ where: { hash: payload.spec.sealed ?? "" } });
        const bundle = JSON.parse(server.identity.open(Buffer.from(sealed.sealed)).toString("utf8")) as {
            files: { path: string; content: string }[];
        };
        const spec = JSON.parse(Buffer.from(bundle.files[0]?.content ?? "", "base64").toString("utf8"));
        await runner.copyContentToContainer([
            {
                content: JSON.stringify({ ...spec, storage: { ...spec.storage, endpoint: "http://minio:9000" } }),
                target: "/run/fastploy/spec.json",
            },
        ]);
        const { output, exitCode } = await runner.exec([
            "sh",
            "-c",
            `${prepare} && ${RUNNER} --spec /run/fastploy/spec.json 2>&1`,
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

    /** A SQLite database in WAL mode with rows not yet checkpointed, as a running App leaves it, in a fresh folder. */
    async function liveSqlite() {
        const folder = await mkdtemp(path.join(os.tmpdir(), "fastploy-volume-sqlite-"));
        const file = path.join(folder, "app.sqlite");
        const sqlite = new DatabaseSync(file);
        sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
        sqlite.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
        const insert = sqlite.prepare("INSERT INTO notes (body) VALUES (?)");
        for (let index = 0; index < 500; index++) insert.run(`note ${index}`);
        return { folder, file, sqlite };
    }

    /** Puts a host folder's files into the runner's container at the volume's path, owned as an App would own them. */
    async function putVolume(folder: string, files: string[]) {
        await runner.exec(["sh", "-c", `rm -rf ${VOLUME_PATH} && mkdir -p ${VOLUME_PATH}/db`]);
        await runner.copyFilesToContainer(
            files.map((name) => ({ source: path.join(folder, name), target: `${VOLUME_PATH}/db/${name}` })),
        );
        await runner.exec(["sh", "-c", `chown -R 999:999 ${VOLUME_PATH}/db && chmod 0750 ${VOLUME_PATH}/db`]);
    }

    async function backUp(server: FakeServer, seen: Set<string>, organizationId: string, policyId: string) {
        const started = await volumeBackupService.startManual(organizationId, policyId);
        const snapshot = await snapshotTaken(server, seen);
        const task = await next(server, "task.run", seen);
        const ran = await runTask(server, task, "true");
        const run = await db().backupRun.findUniqueOrThrow({
            where: { id: started.id },
            include: { artifact: true },
        });
        return { run, snapshot, ...ran };
    }

    it("backs up a live SQLite Volume from its snapshot, restores it into a new image it swaps in, and Undo restore brings the Volume back", async () => {
        const { organizationId, server, volume, policy } = await seed();
        const { folder, file, sqlite } = await liveSqlite();
        onTestFinished(() => rm(folder, { recursive: true, force: true }));
        await putVolume(folder, ["app.sqlite", "app.sqlite-wal", "app.sqlite-shm"]);
        const seen = new Set<string>();

        const { run, snapshot, payload, spec, output } = await backUp(server, seen, organizationId, policy.id);

        // The snapshot of the Volume's image, bound read-only into a task on its Server, as root.
        expect(snapshot.volume).toBe(volume.handle);
        expect(payload.spec.volumes).toEqual([
            { volume: volume.handle, path: VOLUME_PATH, readOnly: true, snapshot: snapshot.snapshot },
        ]);
        expect(payload.spec.user).toEqual({ uid: 0, gid: 0 });
        expect(spec).toMatchObject({ engine: "VOLUME", action: "BACKUP", volume: { path: VOLUME_PATH } });
        expect(spec.database).toBeUndefined();
        expect(run, output).toMatchObject({ status: "COMPLETED", errorCode: null });
        expect(run.artifact).toMatchObject({ kind: "VOLUME", codec: "ZSTD", encryptionFormat: "FPBACK02" });
        // The run's credential writes its own objects and deletes none.
        const runStorage = new S3Client({
            endpoint,
            region: "us-east-1",
            forcePathStyle: true,
            credentials: {
                accessKeyId: spec.storage.accessKey,
                secretAccessKey: spec.storage.secretKey,
                sessionToken: spec.storage.sessionToken,
            },
        });
        await expect(
            runStorage.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: run.artifact?.objectKey ?? "" })),
        ).rejects.toThrow(/Access Denied|AccessDenied/);
        // Once the run ended, its snapshot is deleted from the Server.
        const deleted = await next(server, "volume.snapshotDelete", seen);
        expect(deleted.payload).toEqual({ snapshot: snapshot.snapshot });
        await succeed(server, deleted);
        expect(await db().volumeSnapshot.count({ where: { name: snapshot.snapshot } })).toBe(0);

        // The App writes on after the Backup; the restore brings the Volume back to the Backup's rows.
        sqlite.exec("DELETE FROM notes WHERE id > 10");
        const restore = await volumeRestoreService.start(organizationId, run.artifact?.id ?? "", volume.id);
        const created = await next(server, "volume.create", seen);
        expect(created.payload).toMatchObject({ volume: restore.replacementHandle, sizeBytes: 1024 * 1024 * 1024 });
        await succeed(server, created);
        const restoring = await next(server, "task.run", seen);
        const restored = await runTask(server, restoring, `rm -rf ${VOLUME_PATH} && mkdir -p ${VOLUME_PATH}`);
        expect(restored.payload.spec.volumes).toEqual([
            { volume: restore.replacementHandle, path: VOLUME_PATH, readOnly: false, snapshot: null },
        ]);
        expect(restored.spec).toMatchObject({ engine: "VOLUME", action: "RESTORE" });
        expect(restored.exitCode, restored.output).toBe(0);
        // Nothing changed before the Volume is saved: it still mounts its own image.
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle).toBe(volume.handle);
        const saved = await snapshotTaken(server, seen);
        expect(saved.volume).toBe(volume.handle);
        await volumeRestoreService.reconcile(restore.id);

        const swapped = await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } });
        expect(swapped, restored.output).toMatchObject({ status: "COMPLETED", volumePhase: "SWAPPED" });
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle).toBe(
            restore.replacementHandle,
        );
        expect(await db().volumeDeletion.findUnique({ where: { handle: volume.handle } })).not.toBeNull();
        // Every file came back with its owner and mode, and the database passes its integrity check with its rows.
        const { output: listing } = await runner.exec(["stat", "-c", "%u:%g %a %n", `${VOLUME_PATH}/db`]);
        expect(listing.trim()).toBe(`999:999 750 ${VOLUME_PATH}/db`);
        const back = await mkdtemp(path.join(os.tmpdir(), "fastploy-volume-restored-"));
        onTestFinished(() => rm(back, { recursive: true, force: true }));
        for (const name of ["app.sqlite", "app.sqlite-wal"]) {
            const stream = await runner.copyArchiveFromContainer(`${VOLUME_PATH}/db/${name}`);
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(chunk as Buffer);
            await writeFile(path.join(back, `${name}.tar`), Buffer.concat(chunks));
            await extract({ file: path.join(back, `${name}.tar`), cwd: back });
        }
        const copy = new DatabaseSync(path.join(back, "app.sqlite"));
        expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(copy.prepare("SELECT count(*) AS rows FROM notes").get()).toEqual({ rows: 500 });
        copy.close();
        sqlite.close();
        expect((await readFile(file)).length).toBeGreaterThan(0);

        // Undo restore: the Volume as it was before the restore, cloned from the snapshot the restore saved first.
        const undo = await volumeRestoreService.undo(organizationId, restore.id);
        const cloned = await next(server, "volume.clone", seen);
        expect(cloned.payload).toMatchObject({ volume: undo.replacementHandle, snapshot: saved.snapshot });
        await succeed(server, cloned);
        const savedAgain = await snapshotTaken(server, seen);
        expect(savedAgain.volume).toBe(restore.replacementHandle);
        await volumeRestoreService.reconcile(undo.id);
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: undo.id } })).toMatchObject({
            status: "COMPLETED",
            volumePhase: "SWAPPED",
        });
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle).toBe(
            undo.replacementHandle,
        );
        expect(
            await db().volumeDeletion.findUnique({ where: { handle: restore.replacementHandle ?? "" } }),
        ).not.toBeNull();
    }, 600_000);

    /** Fills the Volume in the runner's container with a file this large, and as many copies that share its blocks. */
    async function fillVolume(megabytes: number, copies: number) {
        onTestFinished(async () => void (await emptyVolume()));
        const { output, exitCode } = await runner.exec([
            "sh",
            "-c",
            [
                mountVolume(1024 ** 3, VOLUME_PATH),
                `yes "a note that is kept" | head -c ${megabytes}M > ${VOLUME_PATH}/notes`,
                `for copy in $(seq ${copies}); do cp --reflink=always ${VOLUME_PATH}/notes ${VOLUME_PATH}/copy-$copy; done`,
                `sync && df --output=pcent ${VOLUME_PATH} | tail -1`,
            ].join(" && "),
        ]);
        expect(exitCode, output).toBe(0);
        return Number.parseInt(output, 10);
    }
    const emptyVolume = () => runner.exec(["umount", VOLUME_PATH]);

    it("restores a nearly full Volume into an image of its size", async () => {
        const { organizationId, server, volume, policy } = await seed();
        const seen = new Set<string>();
        expect(await fillVolume(820, 0)).toBeGreaterThanOrEqual(90);
        const { run, output } = await backUp(server, seen, organizationId, policy.id);
        expect(run.artifact, output).toMatchObject({ fileCount: 1, excessBytes: BigInt(0) });
        await emptyVolume();

        await volumeRestoreService.start(organizationId, run.artifact?.id ?? "", volume.id);
        const created = await next(server, "volume.create", seen);
        expect(created.payload).toMatchObject({ sizeBytes: 1024 ** 3 });
        await succeed(server, created);
        const task = await next(server, "task.run", seen);
        const restored = await runTask(server, task, mountVolume(1024 ** 3, VOLUME_PATH));

        expect(restored.exitCode, restored.output).toBe(0);
    }, 600_000);

    it("restores files that shared blocks on a lost Server into an image with room for each", async () => {
        const { organizationId, server: lost, volume, policy, app } = await seed(2);
        const [target] = required(fake).servers;
        assert.isDefined(target);
        for (const [index, { id }] of [lost, target].entries())
            await db().computeNode.update({
                where: { id },
                data: { roles: ["general", "database"], meshAddress: `10.192.38.${index + 4}/24`, schedulable: true },
            });
        const seen = new Set<string>();
        expect(await fillVolume(600, 1)).toBeLessThan(80);
        const { run, output } = await backUp(lost, seen, organizationId, policy.id);
        expect(run.artifact, output).toMatchObject({ fileCount: 2 });
        await emptyVolume();
        const now = new Date();
        await db().serverLease.create({
            data: { serverId: lost.id, renewedAt: now, watchingSince: now, contacts: [], epochs: [] },
        });
        await db().computeNode.update({ where: { id: lost.id }, data: { lostAt: now, lossConfirmedAt: now } });
        await db().agentSession.updateMany({ where: { serverId: lost.id }, data: { closedAt: now } });

        const { id } = await volumeRelocationService.restore(organizationId, app.id, { targetServerId: target.id });
        const created = await next(target, "volume.create", seen);
        const { sizeBytes } = created.payload as { sizeBytes: number };
        await succeed(target, created);
        const task = await next(target, "task.run", seen);
        const restored = await runTask(target, task, mountVolume(sizeBytes, VOLUME_PATH));
        expect(restored.exitCode, restored.output).toBe(0);
        const { id: restoreId } = await db().restoreRun.findFirstOrThrow({ where: { recoveryId: id } });
        await volumeRestoreService.reconcile(restoreId);
        await volumeRelocationService.reconcileOpen();

        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            serverId: target.id,
            size: 1024,
            imageSize: sizeBytes / 1024 ** 2,
        });
        expect(sizeBytes).toBeLessThan(1.5 * 1024 ** 3);
    }, 600_000);

    it("fails a Volume Backup the storage does not hold as the runner reported, deletes what it wrote, and its snapshot", async () => {
        const { organizationId, server, policy } = await seed();
        const { folder, sqlite } = await liveSqlite();
        onTestFinished(() => rm(folder, { recursive: true, force: true }));
        sqlite.close();
        await putVolume(folder, ["app.sqlite"]);
        const seen = new Set<string>();
        const started = await volumeBackupService.startManual(organizationId, policy.id);
        const artifact = await db().backupArtifact.findUniqueOrThrow({ where: { runId: started.id } });
        const snapshot = await snapshotTaken(server, seen);
        const task = await next(server, "task.run", seen);
        // A part goes missing before the worker reads the result, as a partial upload would leave it.
        const original = backupTasksService.recordEnded.bind(backupTasksService);
        vi.spyOn(backupTasksService, "recordEnded").mockImplementation(async (taskId) => {
            await objectStorageClient(minio, endpoint).send(
                new DeleteObjectCommand({ Bucket: BUCKET, Key: `${artifact.objectKey}.parts` }),
            );
            return original(taskId);
        });

        const { output, exitCode } = await runTask(server, task, "true");

        expect(exitCode, output).toBe(0);
        expect(await db().backupRun.findUniqueOrThrow({ where: { id: started.id } })).toMatchObject({
            status: "FAILED",
            errorCode: "RUNNER_RESULT_MISMATCH",
            activeKey: null,
        });
        const left = await objectStorageClient(minio, endpoint).send(
            new ListObjectsV2Command({
                Bucket: BUCKET,
                Prefix: `organizations/${organizationId}/backup-policies/${policy.id}/runs/${started.id}/`,
            }),
        );
        expect(left.Contents ?? []).toEqual([]);
        const deleted = await next(server, "volume.snapshotDelete", seen);
        expect(deleted.payload).toEqual({ snapshot: snapshot.snapshot });
    }, 600_000);

    it("deletes an App at once with its Backups: no last Backup, its Replicas leave the Server, then its image", async () => {
        const { organizationId, server, volume, policy, app } = await seed();
        const deployment = await db().appDeployment.create({
            data: {
                id: `deployment-${app.id}`,
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
            },
        });
        await db().replica.create({
            data: {
                id: "r-notes-1",
                appId: app.id,
                environmentId: app.environmentId,
                deploymentId: deployment.id,
                serverId: server.id,
            },
        });
        const { folder, sqlite } = await liveSqlite();
        onTestFinished(() => rm(folder, { recursive: true, force: true }));
        sqlite.close();
        await putVolume(folder, ["app.sqlite"]);
        const seen = new Set<string>();
        const { run, exitCode, output } = await backUp(server, seen, organizationId, policy.id);
        expect(exitCode, output).toBe(0);
        expect(run.status).toBe("COMPLETED");
        const snapshots = server.operations("volume.snapshot").length;
        const prefix = `organizations/${organizationId}/backup-policies/${policy.id}/`;
        const stored = () =>
            objectStorageClient(minio, endpoint).send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
        expect((await stored()).Contents ?? []).not.toEqual([]);

        await appDeletionService.deleteById(app.id);

        // Gone at once, with no last Backup of its Volume.
        expect(server.operations("volume.snapshot")).toHaveLength(snapshots);
        expect(await db().backupRun.count({ where: { policyId: policy.id } })).toBe(1);
        expect(await db().app.findUnique({ where: { id: app.id } })).toBeNull();
        expect(await db().replica.count({ where: { appId: app.id } })).toBe(0);
        const deleted = await next(server, "volume.delete", seen);
        expect(deleted.payload).toEqual({ volume: volume.handle });
        expect(JSON.stringify(server.latest("workloads.desired")?.payload ?? null)).not.toContain(app.id);
        // Its schedule and its Backups go with it.
        expect(await db().backupPolicy.findUniqueOrThrow({ where: { id: policy.id } })).toMatchObject({
            appId: null,
            volumeId: null,
            enabled: false,
            deletedAt: expect.any(Date),
        });
        expect(await db().backupArtifact.findUniqueOrThrow({ where: { runId: run.id } })).toMatchObject({
            deletedAt: expect.any(Date),
            deletionStatus: "COMPLETED",
        });
        expect((await stored()).Contents ?? []).toEqual([]);
    }, 600_000);

    it("runs a Volume Backup's task on the Server holding the Volume, never on another", async () => {
        const { organizationId, server, policy } = await seed(2);
        const [other] = fake?.servers ?? [];
        assert.isDefined(other);
        const seen = new Set<string>();

        await volumeBackupService.startManual(organizationId, policy.id);
        await snapshotTaken(server, seen);
        await next(server, "task.run", seen);

        await agentWorkService.deliver(other.id);
        expect(other.operations("task.run")).toEqual([]);
        expect(other.operations("volume.snapshot")).toEqual([]);
    }, 600_000);

    it("fails a Volume Backup whose snapshot the Server could not take, and starts no task", async () => {
        const { organizationId, server, policy } = await seed();
        const seen = new Set<string>();
        const started = await volumeBackupService.startManual(organizationId, policy.id);
        const item = await next(server, "volume.snapshot", seen);

        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "FAILED",
            output: null,
            error: "a snapshot needs 20% of the volume filesystem free",
            data: null,
        });

        expect(await db().backupRun.findUniqueOrThrow({ where: { id: started.id } })).toMatchObject({
            status: "FAILED",
            errorCode: "VOLUME_SNAPSHOT_FAILED",
            taskId: null,
        });
        await agentWorkService.deliver(server.id);
        expect(server.operations("task.run")).toEqual([]);
    }, 600_000);

    it("tests the latest Volume Backup on its schedule in a throwaway Volume of its Server, checks every file, then deletes that Volume", async () => {
        const { organizationId, server, volume, policy, app } = await seed();
        const { folder, sqlite } = await liveSqlite();
        onTestFinished(() => rm(folder, { recursive: true, force: true }));
        await putVolume(folder, ["app.sqlite", "app.sqlite-wal", "app.sqlite-shm"]);
        sqlite.close();
        const seen = new Set<string>();
        const { run, output } = await backUp(server, seen, organizationId, policy.id);
        expect(run, output).toMatchObject({ status: "COMPLETED" });
        // The Backup records the files its manifest lists, which a Test restore must write as many of.
        expect(run.artifact?.fileCount).toBe(3);
        expect(Number(run.artifact?.fileBytes)).toBeGreaterThan(0);
        await succeed(server, await next(server, "volume.snapshotDelete", seen));
        const slot = new Date("2026-12-13T04:30:00.000Z");

        const started = await backupVerificationService.start(organizationId, run.artifact?.id ?? "", {
            trigger: "SCHEDULED",
            scheduleSlot: slot,
        });

        // A throwaway image with room for the Backup's files, on its Server, which a storage report never quarantines.
        const created = await next(server, "volume.create", seen);
        const throwaway = (created.payload as { volume: string }).volume;
        const { sizeBytes } = created.payload as { sizeBytes: number };
        expect(sizeBytes).toBeGreaterThan(512 * 1024 ** 2 + Number(run.artifact?.fileBytes));
        expect(sizeBytes).toBeLessThan(1024 ** 3);
        expect(throwaway).not.toBe(volume.handle);
        await serverStorageService.recordReport(server.id, storageReport([volume.handle, throwaway]));
        expect((await volumeService.workFor(server.id)).filter(({ kind }) => kind === "volume.quarantine")).toEqual([]);
        expect(await db().backupVerification.findUniqueOrThrow({ where: { id: started.id } })).toMatchObject({
            status: "PENDING",
            trigger: "SCHEDULED",
            scheduleSlot: slot,
            serverId: server.id,
            volumeHandle: throwaway,
        });
        await succeed(server, created);

        // The runner restores the Backup into it, as root, checking every file against the manifest.
        const task = await next(server, "task.run", seen);
        const tested = await runTask(server, task, `rm -rf ${VOLUME_PATH} && mkdir -p ${VOLUME_PATH}`);
        expect(tested.payload.spec.volumes).toEqual([
            { volume: throwaway, path: VOLUME_PATH, readOnly: false, snapshot: null },
        ]);
        expect(tested.payload.spec.user).toEqual({ uid: 0, gid: 0 });
        expect(tested.spec).toMatchObject({ engine: "VOLUME", action: "RESTORE", runId: started.id });
        expect(tested.exitCode, tested.output).toBe(0);
        const verification = await db().backupVerification.findUniqueOrThrow({ where: { id: started.id } });
        expect(verification, tested.output).toMatchObject({
            status: "COMPLETED",
            restoreVerified: true,
            fileCount: 3,
            restoredSizeBytes: run.artifact?.fileBytes,
            errorCode: null,
            volumeHandle: null,
        });
        expect(
            (await db().backupArtifact.findUniqueOrThrow({ where: { id: run.artifact?.id } })).lastVerifiedAt,
        ).toEqual(verification.finishedAt);
        // Its throwaway Volume is deleted; the Volume and its App were never touched.
        const deleted = await next(server, "volume.delete", seen);
        expect(deleted.payload).toEqual({ volume: throwaway });
        const after = await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } });
        expect(after).toMatchObject({ handle: volume.handle, state: "READY" });
        expect(await db().restoreRun.count()).toBe(0);
        expect(await db().appDeployment.count({ where: { appId: app.id } })).toBe(0);
        await alertDetectionService.checkBackups();
        expect(await db().alert.count({ where: { kind: "BACKUP_FAILED", resolvedAt: null } })).toBe(0);
    }, 600_000);

    it("fails the Test restore of a damaged Volume Backup, raises Backup failed, and still deletes the throwaway Volume", async () => {
        const { organizationId, server, policy } = await seed();
        const { folder, sqlite } = await liveSqlite();
        onTestFinished(() => rm(folder, { recursive: true, force: true }));
        sqlite.close();
        await putVolume(folder, ["app.sqlite"]);
        const seen = new Set<string>();
        const { run } = await backUp(server, seen, organizationId, policy.id);
        expect(run.status).toBe("COMPLETED");
        // The Backup loses its data in its storage after it was taken.
        await objectStorageClient(minio, endpoint).send(
            new DeleteObjectCommand({ Bucket: BUCKET, Key: `${run.artifact?.objectKey}.parts` }),
        );

        const started = await backupVerificationService.start(organizationId, run.artifact?.id ?? "", {
            trigger: "SCHEDULED",
            scheduleSlot: new Date("2026-12-13T04:30:00.000Z"),
        });
        const deletedVolumes: unknown[] = [];
        const tryOnce = async () => {
            const created = await next(server, "volume.create", seen);
            await succeed(server, created);
            const tested = await runTask(
                server,
                await next(server, "task.run", seen),
                `rm -rf ${VOLUME_PATH} && mkdir -p ${VOLUME_PATH}`,
            );
            expect(tested.exitCode, tested.output).not.toBe(0);
            const deleted = await next(server, "volume.delete", seen);
            deletedVolumes.push(deleted.payload);
            expect(deleted.payload).toEqual({ volume: (created.payload as { volume: string }).volume });
            await succeed(server, deleted);
            return {
                output: tested.output,
                verification: await db().backupVerification.findUniqueOrThrow({ where: { id: started.id } }),
            };
        };

        // Its storage may have failed for a moment, so it is tried once more before anyone is alerted.
        const first = await tryOnce();
        expect(first.verification, first.output).toMatchObject({ status: "PENDING", attempt: 2, errorCode: null });
        await alertDetectionService.checkBackups();
        expect(await db().alert.count({ where: { kind: "BACKUP_FAILED", resolvedAt: null } })).toBe(0);
        await backupTasksService.reconcileOpen();

        const second = await tryOnce();
        expect(second.verification, second.output).toMatchObject({
            status: "FAILED",
            restoreVerified: false,
            errorCode: "STORAGE_FAILED",
            errorMessage:
                "Fastploy couldn't read this Backup: its files in storage are missing or damaged, or its Storage Connection can't reach them.",
        });
        expect(new Set(deletedVolumes).size).toBe(2);
        // As a database's failed Test restore does, it raises Backup failed for the schedule.
        await alertDetectionService.checkBackups();
        const [alert] = await db().alert.findMany({ where: { kind: "BACKUP_FAILED", resolvedAt: null } });
        expect(alert?.subjectId).toBe(policy.id);
        expect(alert?.detail).toContain("The latest Backup failed its Test restore.");
    }, 600_000);

    it("stops a Volume Backup's Test restore while its throwaway Volume is being made, starts no task, and deletes that Volume", async () => {
        const { organizationId, server, policy } = await seed();
        const { folder, sqlite } = await liveSqlite();
        onTestFinished(() => rm(folder, { recursive: true, force: true }));
        sqlite.close();
        await putVolume(folder, ["app.sqlite"]);
        const seen = new Set<string>();
        const { run } = await backUp(server, seen, organizationId, policy.id);
        const started = await backupVerificationService.start(organizationId, run.artifact?.id ?? "");
        const created = await next(server, "volume.create", seen);

        await backupOperationCancellationService.cancelVerification(organizationId, started.id);
        await succeed(server, created);

        expect(await db().backupVerification.findUniqueOrThrow({ where: { id: started.id } })).toMatchObject({
            status: "CANCELLED",
            taskId: null,
            volumeHandle: null,
        });
        expect((await next(server, "volume.delete", seen)).payload).toEqual({
            volume: (created.payload as { volume: string }).volume,
        });
        expect(server.operations("task.run")).toHaveLength(1);
    }, 600_000);
});

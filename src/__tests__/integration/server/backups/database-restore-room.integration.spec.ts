import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Network, type StartedNetwork } from "testcontainers";
import { DatabaseOnVolume, databaseEngines } from "@/__tests__/database-on-volume.utils";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createBucket, startObjectStorage, type TestObjectStorage } from "@/__tests__/minio.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import backupExecutionService from "@/server/backups/backup-execution.service";
import databaseRestoreService from "@/server/backups/database-restore.service";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1";
import { taskRunZodModel } from "@/shared/agent-protocol/v1/runtime";
import backupTasksService from "@/worker/jobs/backup-tasks.service";

const execFileAsync = promisify(execFile);
const BUCKET = "backups";
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const VOLUME_MB = 1024;
/** About 150 MB of rows: more than the nearly full Volume has free, less than it holds. */
const ROWS = 150_000;
const ENDED = ["COMPLETED", "FAILED", "CANCELLED"];

/** A Backup that says far too little of itself, so its restore empties the database and then fills the Volume. */
const TOO_LITTLE = { dataBytes: 1, dumpBytes: 1, savedDumpBytes: 1 };

type RunnerSpec = { action: string; dump?: object; database: object; storage: object };
type Steps = { specOf?: (spec: RunnerSpec) => RunnerSpec; prelude?: (step: "task" | "growth") => Promise<void> };

/** Roles a person made beside the App's, and what each owns and was granted; `gone` is dropped before the restore. */
const ROLES = `
CREATE ROLE reader LOGIN; CREATE ROLE "odd ""role; --" LOGIN; CREATE ROLE writer LOGIN; CREATE ROLE gone; CREATE ROLE intruder;
CREATE SCHEMA shop AUTHORIZATION writer;
GRANT USAGE ON SCHEMA shop TO reader, gone; GRANT CREATE ON SCHEMA public TO writer;
CREATE TABLE shop.orders (id serial PRIMARY KEY, owner text);
INSERT INTO shop.orders (owner) VALUES ('a'), ('b');
ALTER TABLE shop.orders OWNER TO writer;
GRANT SELECT ON shop.orders TO gone, "odd ""role; --"; GRANT SELECT ON shop.orders TO reader WITH GRANT OPTION;
GRANT UPDATE (owner) ON shop.orders TO reader;
CREATE TABLE shop.legacy (id int); ALTER TABLE shop.legacy OWNER TO gone; GRANT SELECT ON shop.legacy TO reader;
CREATE VIEW shop.totals AS SELECT count(*) FROM shop.orders; ALTER VIEW shop.totals OWNER TO reader;
CREATE FUNCTION shop.total(since int, VARIADIC labels text[]) RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM shop.orders';
ALTER FUNCTION shop.total OWNER TO writer; REVOKE ALL ON FUNCTION shop.total FROM PUBLIC; GRANT EXECUTE ON FUNCTION shop.total TO reader;
CREATE FUNCTION shop.note() RETURNS text LANGUAGE sql AS $$ SELECT '
GRANT ALL ON TABLE shop.orders TO intruder;
' $$;
ALTER TABLE shop.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY everything ON shop.orders TO reader USING (true);
CREATE POLICY nothing ON shop.orders FOR UPDATE TO gone, "odd ""role; --" USING (false);
CREATE POLICY abandoned ON shop.orders FOR DELETE TO gone USING (false);
ALTER DEFAULT PRIVILEGES FOR ROLE writer IN SCHEMA shop GRANT SELECT ON TABLES TO reader;
ALTER DEFAULT PRIVILEGES FOR ROLE writer REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
SELECT lo_create(4711), lo_create(4712);
ALTER LARGE OBJECT 4711 OWNER TO writer; ALTER LARGE OBJECT 4712 OWNER TO writer;
GRANT SELECT ON LARGE OBJECT 4711 TO reader; GRANT SELECT ON LARGE OBJECT 4712 TO reader;
`;

/** Who owns what, may do what with it, and gets what on new objects; one line each. */
const PERMISSIONS = `
WITH object (name, owner, acl) AS (
    SELECT c.oid::regclass::text, relowner, coalesce(relacl, acldefault(CASE relkind WHEN 'S' THEN 's' ELSE 'r' END::"char", relowner)) FROM pg_class c
        JOIN pg_namespace n ON n.oid = relnamespace WHERE nspname = 'shop' AND relkind IN ('r', 'v', 'S')
    UNION ALL SELECT attrelid::regclass || '.' || attname, NULL, attacl FROM pg_attribute WHERE attrelid = to_regclass('shop.orders') AND attacl IS NOT NULL
    UNION ALL SELECT p.oid::regprocedure::text, proowner, coalesce(proacl, acldefault('f', proowner)) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = pronamespace WHERE nspname = 'shop'
    UNION ALL SELECT nspname, nspowner, coalesce(nspacl, acldefault('n', nspowner)) FROM pg_namespace WHERE nspname IN ('shop', 'public')
    UNION ALL SELECT 'large object ' || oid, lomowner, coalesce(lomacl, acldefault('L', lomowner)) FROM pg_largeobject_metadata
    UNION ALL SELECT 'new ' || defaclobjtype::text || ' in ' || defaclnamespace::regnamespace::text, defaclrole, defaclacl FROM pg_default_acl
    UNION ALL SELECT 'policy ' || polname || ' for ' || (SELECT string_agg(r::regrole::text, ',' ORDER BY r::regrole::text) FROM unnest(polroles) r), NULL, NULL FROM pg_policy
)
SELECT string_agg(line, chr(10) ORDER BY line COLLATE "C") FROM (
    SELECT name || ' is ' || owner::regrole AS line FROM object WHERE owner IS NOT NULL
    UNION ALL SELECT name FROM object WHERE owner IS NULL AND acl IS NULL
    UNION ALL SELECT name || ': ' || privilege_type || CASE WHEN is_grantable THEN '*' ELSE '' END || ' to ' || CASE grantee WHEN 0 THEN 'PUBLIC' ELSE grantee::regrole::text END
        FROM object, aclexplode(acl)
) lines`;

/**
 * A dump restored into its own running database, whose Volume is nearly full, with each engine's real server on an XFS
 * image that grows while it runs, and the real backup runner: the control plane hands out the tasks and the Volume's
 * growth through a FakeAgent, and this spec does on the container what the Agent does on a Server.
 */
describe("the room of a restore into a running database", () => {
    const ctx = createPrismaTestContext("database-restore-room");
    const db = () => ctx.getDataAccess().client;
    let network: StartedNetwork;
    let minio: TestObjectStorage;
    let endpoint: string;
    let directory: string;
    const binaries = { runner: "", clickhouse: "" };
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;
    let database: DatabaseOnVolume | undefined;

    beforeAll(async () => {
        directory = await mkdtemp(path.join(os.tmpdir(), "fastploy-restore-room-"));
        binaries.runner = path.join(directory, "runner");
        binaries.clickhouse = path.join(directory, "clickhouse");
        const build = (target: string, command: string) =>
            execFileAsync("go", ["build", "-o", target, command], {
                cwd: path.join(process.cwd(), "backup-runner"),
                env: {
                    ...process.env,
                    CGO_ENABLED: "0",
                    GOOS: "linux",
                    GOARCH: process.arch === "arm64" ? "arm64" : "amd64",
                },
            });
        await build(binaries.runner, "./cmd/fastploy-backup-runner");
        await build(binaries.clickhouse, "./cmd/fastploy-clickhouse");
        network = await new Network().start();
        minio = await startObjectStorage(network);
        endpoint = minio.endpoint.replace("localhost", "127.0.0.1");
        await createBucket(minio, BUCKET, endpoint);
    }, 600_000);
    afterAll(async () => {
        await minio?.stop();
        await network?.stop();
        await rm(directory, { recursive: true, force: true });
        await closeListenConnection();
    });
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "database-restore-room-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "database-restore-room-integration-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
    });
    afterEach(async () => {
        await fake?.close();
        await database?.stop();
        database = undefined;
        vi.unstubAllEnvs();
    });

    /** A 100 GiB volume filesystem, so `freeGib` of it less the tenth a restore keeps free is there to grow into. */
    const reportFree = (server: FakeServer, freeGib: number) =>
        serverStorageService.recordReport(server.id, {
            collectedAt: new Date().toISOString(),
            filesystem: {
                kind: "loop",
                device: "/dev/loop0",
                sizeBytes: 100 * GIB,
                usedBytes: (100 - freeGib) * GIB,
                freeBytes: freeGib * GIB,
                reflink: true,
                directIo: true,
            },
            error: null,
            volumes: [],
            orphans: [],
            returned: [],
        });

    async function setup(engine: (typeof databaseEngines)[number][1]) {
        fake = await startFakeAgent({ servers: 1 });
        const [server] = fake.servers;
        assert.isDefined(server);
        database = await DatabaseOnVolume.start(engine, VOLUME_MB, network, binaries);
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { organizationId } = compute;
        const { project, environment } = await createTestProjectAndEnvironment("Room", organizationId, compute.id);
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId,
                name: "MinIO",
                bucketName: BUCKET,
                endpoint,
                region: "us-east-1",
                usePathStyle: true,
                roleArn: "arn:minio:iam:::role/fastploy",
                encryptedAccessKeyId: CryptoUtils.encrypt(minio.accessKeyId),
                encryptedSecretKey: CryptoUtils.encrypt(minio.secretAccessKey),
            },
        });
        const app = await db().app.create({
            data: {
                name: "shop-db",
                appType: engine.appType,
                projectId: project.id,
                environmentId: environment.id,
                containerImageSource: engine.image,
                encryptedVariables: EnvVarUtils.encrypt(engine.variables),
                appPorts: { create: [{ port: engine.port }] },
                appVolumes: {
                    create: [
                        {
                            containerMountPath: engine.dataDirectory,
                            size: VOLUME_MB,
                            imageSize: VOLUME_MB,
                            serverId: server.id,
                            state: "READY",
                        },
                    ],
                },
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId,
                computeId: compute.id,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "shop-db daily",
                kind: "DATABASE_LOGICAL",
                databaseEngine: engine.engine,
                databaseVersion: engine.version,
                schedule: "0 3 * * *",
                maxAttempts: 1,
                retentionCount: 20,
                verificationMode: "MANUAL",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
            },
        });
        await reportFree(server, 60);
        return {
            organizationId,
            server,
            appId: app.id,
            policyId: policy.id,
            running: database,
            seen: new Set<string>(),
            outputs: [] as string[],
        };
    }
    type Context = Awaited<ReturnType<typeof setup>>;

    const answerTo = (item: { id: string }) => ({ workId: item.id, attempt: 1, output: null, error: null, data: null });

    /** Runs the task's runner in the database's container, as the bundle sealed to the Server says. */
    async function runTask({ server, running, outputs }: Context, item: AgentWorkItem, { specOf, prelude }: Steps) {
        const { id, spec } = taskRunZodModel.parse(item.payload);
        const artifact = await db().sealedArtifact.findUniqueOrThrow({ where: { hash: spec.sealed ?? "" } });
        const bundle = JSON.parse(server.identity.open(Buffer.from(artifact.sealed)).toString("utf8"));
        const sealed: RunnerSpec = JSON.parse(Buffer.from(bundle.files[0].content, "base64").toString("utf8"));
        const restores = sealed.action === "RESTORE";
        if (restores) await prelude?.("task");
        const { output, exitCode } = await running.run(restores && specOf ? specOf(sealed) : sealed);
        outputs.push(`${sealed.action} ${output}`);
        const data = { address: null, exitCode, oomKilled: false, timedOut: false, cancelled: false, fenced: false };
        const ended =
            exitCode === 0
                ? { state: "SUCCEEDED" as const, error: null }
                : { state: "FAILED" as const, error: `The command exited with code ${exitCode}.` };
        await server.sendResult({ ...answerTo(item), ...ended, output, data });
        await backupTasksService.recordEnded(id);
    }

    /** Does what the Server was asked to since: grows the Volume, or runs the runner. */
    async function step(context: Context, steps: Steps = {}) {
        const { server, running, seen } = context;
        await agentWorkService.deliver(server.id);
        const item = server
            .operations()
            .find(({ id, kind }) => /^(task\.run|volume\.resize)$/.test(kind) && !seen.has(id));
        if (!item) return;
        seen.add(item.id);
        if (item.kind === "task.run") return runTask(context, item, steps);
        await steps.prelude?.("growth");
        await running.grow((item.payload as { sizeBytes: number }).sizeBytes);
        await server.sendResult({ ...answerTo(item), state: "SUCCEEDED" });
    }

    /** Goes on until the restore ended, with the first answer of each kind changed as `steps` says. */
    async function settle(context: Context, restoreId: string, steps?: Steps) {
        for (let round = 0; round < 40; round++) {
            const restore = await db().restoreRun.findUniqueOrThrow({ where: { id: restoreId } });
            if (ENDED.includes(restore.status)) return restore;
            await step(context, steps);
        }
        throw new Error(`The restore did not end. ${context.outputs.join("\n")}`);
    }

    async function backUp(context: Context) {
        const { id } = await backupExecutionService.startManual(context.organizationId, context.policyId);
        await step(context);
        const run = await db().backupRun.findUniqueOrThrow({ where: { id }, include: { artifact: true } });
        expect(run, context.outputs.join("\n")).toMatchObject({ status: "COMPLETED" });
        assert.isNotNull(run.artifact);
        return run.artifact;
    }

    const emptied = ({ outputs }: Context) => outputs.some((output) => output.includes('"databaseEmptied":true'));
    const volumeOf = (appId: string) => db().appVolume.findFirstOrThrow({ where: { appId } });

    it.each(databaseEngines)(
        "%s: refuses, grows or puts back, and never leaves the database without its data",
        async (_name, engine) => {
            const context = await setup(engine);
            const { organizationId, server, appId, running, outputs } = context;
            const restoreOf = (artifactId: string) => databaseRestoreService.start(organizationId, artifactId, appId);
            await running.fill(ROWS);
            await running.mark("backed-up");
            const backup = await backUp(context);
            expect(Number(backup.fileBytes)).toBeGreaterThan(100 * MIB);
            // The database holds little when it is restored, and the rest of its Volume is taken.
            await running.empty();
            await running.mark("before-restore");
            await running.leaveFree(90);

            // Its Server has no room either: refused, and nothing changed.
            await reportFree(server, 10);
            const refused = await settle(context, (await restoreOf(backup.id)).id);
            expect(await running.state(), refused.errorMessage ?? "").toBe("0 before-restore");
            expect(refused).toMatchObject({ status: "FAILED", errorCode: "VOLUME_TOO_SMALL", databaseEmptied: false });
            expect(refused.errorMessage).toMatch(
                /^This restore needs 1(\.\d+)? GB in the database's Volume, which holds 1 GB, and \S+ has 0 B of Volume space to spare, with a tenth kept free\. .* Nothing was changed\.$/,
            );

            // With room there, the Volume grows while the database runs, and says so.
            await reportFree(server, 60);
            const restore = await restoreOf(backup.id);
            const restored = await settle(context, restore.id);
            expect(await running.state(), outputs.join("\n")).toBe(`${ROWS} backed-up`);
            expect(restored).toMatchObject({ status: "COMPLETED", errorMessage: null });
            const { imageSize } = await volumeOf(appId);
            expect(imageSize).toBeGreaterThan(VOLUME_MB);
            expect(await db().appEvent.findFirstOrThrow({ where: { appId } })).toMatchObject({
                reason: "VOLUME_ENLARGED",
                message: expect.stringContaining(`The Volume at ${engine.dataDirectory} takes 1`),
            });

            // Undo restore into the Volume, full again.
            await running.leaveFree(90);
            const undo = await databaseRestoreService.rollback(organizationId, restore.id);
            expect(await settle(context, undo.id), outputs.join("\n")).toMatchObject({ status: "COMPLETED" });
            expect(await running.state()).toBe("0 before-restore");

            // The room runs out all the same, as for a Backup that says too little of itself: the copy saved first
            // goes back without anyone asking.
            await running.anyRoom();
            await running.mark("before-overflow");
            await running.leaveFree(140);
            const overflown = await settle(context, (await restoreOf(backup.id)).id, {
                specOf: (spec) => (emptied(context) ? spec : { ...spec, dump: TOO_LITTLE }),
            });
            expect(emptied(context), outputs.join("\n")).toBe(true);
            expect(await running.state(), outputs.join("\n")).toBe("0 before-overflow");
            expect(overflown).toMatchObject({
                status: "FAILED",
                errorCode: "DISK_FULL",
                databaseEmptied: false,
                errorMessage:
                    "The database ran out of disk space during the restore. Fastploy put back the data saved before the restore. Make its Volume larger, then restore again.",
            });
        },
        900_000,
    );

    it("undoes a restore that left a full Volume and a crashed database, without saving it first", async () => {
        const engine = databaseEngines.find(([name]) => name === "POSTGRESQL")?.[1];
        assert.isDefined(engine);
        const context = await setup(engine);
        const { organizationId, server, appId, running, outputs } = context;
        await running.fill(ROWS);
        await running.mark("backed-up");
        const backup = await backUp(context);
        await running.empty();
        await running.fill(2000);
        await running.mark("before-restore");
        await running.leaveFree(90);
        const restore = await databaseRestoreService.start(organizationId, backup.id, appId);
        let crashed = false;
        // The load fills the Volume, the Server has no room for more, and the database crashes before the saved copy
        // is back.
        const failed = await settle(context, restore.id, {
            specOf: (spec) => (emptied(context) ? spec : { ...spec, dump: TOO_LITTLE }),
            prelude: async () => {
                if (crashed || !emptied(context)) return;
                crashed = true;
                await reportFree(server, 10);
                await running.crashFull();
            },
        });
        expect(failed, outputs.join("\n")).toMatchObject({
            status: "FAILED",
            errorCode: "PUT_BACK_FAILED",
            databaseEmptied: true,
            errorMessage: expect.stringContaining("then undo the restore to bring back the saved copy."),
        });
        const backups = await db().backupRun.count();

        await reportFree(server, 60);
        const undo = await databaseRestoreService.rollback(organizationId, restore.id);
        const undone = await settle(context, undo.id);

        expect(undone, outputs.join("\n")).toMatchObject({ status: "COMPLETED", errorMessage: null });
        expect(await running.state()).toBe("2000 before-restore");
        expect(await db().backupRun.count()).toBe(backups);
        expect(await db().restoreRun.count({ where: { databaseEmptied: true } })).toBe(0);
    }, 900_000);

    it("gives the roles the database has what they owned and were granted, and no role more", async () => {
        const engine = databaseEngines.find(([name]) => name === "POSTGRESQL")?.[1];
        assert.isDefined(engine);
        const context = await setup(engine);
        const { organizationId, appId, running, outputs } = context;
        const permissions = () => running.query(PERMISSIONS);
        await running.fill(ROWS);
        await running.mark("backed-up");
        await running.query(ROLES);
        const backup = await backUp(context);
        const backedUp = await permissions();
        // Since then a role went, and another gets grants on every new table.
        await running.query(
            `REASSIGN OWNED BY gone TO app; DROP OWNED BY gone; DROP ROLE gone; TRUNCATE notes;
            ALTER DEFAULT PRIVILEGES FOR ROLE app GRANT ALL ON TABLES TO intruder;
            ALTER DEFAULT PRIVILEGES FOR ROLE app REVOKE ALL ON FUNCTIONS FROM PUBLIC;
            CREATE TABLE shop.newer (id int); ALTER TABLE shop.orders OWNER TO intruder; REVOKE ALL ON shop.orders FROM reader`,
        );
        await running.mark("before-restore");
        const beforeRestore = await permissions();
        expect(beforeRestore).toContain("shop.newer: SELECT to intruder");

        const restore = await databaseRestoreService.start(organizationId, backup.id, appId);
        expect(await settle(context, restore.id), outputs.join("\n")).toMatchObject({ status: "COMPLETED" });

        // What the role that went owned is the restoring role's, and its grants and policies are gone.
        const expected = backedUp
            .replace("shop.legacy is gone", "shop.legacy is app")
            .replace('policy nothing for gone,"', 'policy nothing for "')
            .split("\n")
            .map((line) => (line.startsWith("shop.legacy: ") ? line.replace(" to gone", " to app") : line))
            .filter((line) => !/ (to|for) gone$/.test(line))
            .sort();
        expect((await permissions()).split("\n").sort()).toEqual(expected);
        expect(await running.query("SELECT count(*) FROM pg_roles WHERE rolname = 'gone'")).toBe("0");
        expect(await running.query("SET ROLE reader; SELECT count(*) FROM shop.orders")).toBe("2");
        await expect(running.query("SET ROLE intruder; SELECT count(*) FROM shop.orders")).rejects.toThrow(
            /permission denied/,
        );

        const undo = await databaseRestoreService.rollback(organizationId, restore.id);
        expect(await settle(context, undo.id), outputs.join("\n")).toMatchObject({ status: "COMPLETED" });
        expect(await permissions()).toBe(beforeRestore);

        // A restore that fails once the database is empty puts the saved copy back by itself.
        await running.leaveFree(140);
        const overflowing = await databaseRestoreService.start(organizationId, backup.id, appId);
        const overflown = await settle(context, overflowing.id, {
            specOf: (spec) => (emptied(context) ? spec : { ...spec, dump: TOO_LITTLE }),
        });
        expect(overflown, outputs.join("\n")).toMatchObject({ status: "FAILED", errorCode: "DISK_FULL" });
        expect(emptied(context)).toBe(true);
        expect(await running.state()).toBe("0 before-restore");
        expect(await permissions()).toBe(beforeRestore);
    }, 900_000);
});

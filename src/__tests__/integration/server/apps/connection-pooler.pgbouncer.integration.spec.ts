import { Client } from "pg";
import {
    GenericContainer,
    getContainerRuntimeClient,
    Network,
    type StartedNetwork,
    type StartedTestContainer,
    Wait,
} from "testcontainers";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import {
    HOLD_COMMAND,
    POOLER_PORTS,
    pgbouncerFiles,
    poolerBundle,
    poolerRolePassword,
    poolerRoleSql,
    poolerSpec,
} from "@/server/apps/connection-pooler.utils";
import postgresExecService from "@/server/apps/postgres-exec.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import pooledDatabasesService from "@/worker/jobs/pooled-databases.service";

const POSTGRES_IMAGE = "postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328";
const APP_ID = "pooled-db";
const database = {
    hostname: "svc-db",
    port: 5432,
    username: "shop",
    password: "shop-password",
    databaseName: "shop",
};

/**
 * PgBouncer as the runtime runs a pooler: its image, the spec's command as PgBouncer's user, the sealed
 * bundle's files at their paths and mode, in front of a real PostgreSQL that holds the pooler's role. The Agent writes
 * the bundle's files owned by the spec's user and starts the command as that user; here the container starts as root
 * to do the same, then drops to it.
 */
describe("a pooler's PgBouncer", () => {
    const ctx = createPrismaTestContext("connection-pooler-pgbouncer");
    let network: StartedNetwork;
    let postgres: StartedTestContainer;
    let pooler: StartedTestContainer;
    const spec = poolerSpec();

    beforeAll(async () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "connection-pooler-integration-key");
        network = await new Network().start();
        postgres = await new GenericContainer(POSTGRES_IMAGE)
            .withNetwork(network)
            .withNetworkAliases(database.hostname)
            .withEnvironment({
                POSTGRES_USER: database.username,
                POSTGRES_PASSWORD: database.password,
                POSTGRES_DB: database.databaseName,
            })
            .withExposedPorts(5432)
            .withWaitStrategy(Wait.forSuccessfulCommand(`pg_isready -h 127.0.0.1 -U ${database.username}`))
            .withLabels(testContainerOwnerLabels())
            .start();
        const admin = connect(postgres.getMappedPort(5432));
        await admin.connect();
        await admin.query(poolerRoleSql(poolerRolePassword(APP_ID)));
        await admin.end();
        pooler = await startPooler();
    }, 180_000);

    afterAll(async () => {
        await pooler?.stop();
        await postgres?.stop();
        await network?.stop();
        vi.unstubAllEnvs();
    });

    async function startPooler(on = network) {
        const { files } = poolerBundle(pgbouncerFiles(APP_ID, database, { connectionPoolSize: 5 }));
        const owner = `${spec.user?.uid}:${spec.user?.gid}`;
        return await new GenericContainer(spec.image)
            .withNetwork(on)
            .withUser("0")
            .withCopyContentToContainer(
                files.map(({ path, mode, content }) => ({
                    target: path,
                    mode,
                    content: Buffer.from(content, "base64"),
                })),
            )
            .withEntrypoint([
                "/bin/bash",
                "-c",
                `chown ${owner} /etc/pgbouncer/*.ini /etc/pgbouncer/userlist.txt && exec setpriv --reuid=${spec.user?.uid} --regid=${spec.user?.gid} --clear-groups -- "$@"`,
                "pooler",
                ...(spec.command ?? []),
            ])
            .withExposedPorts(...Object.values(POOLER_PORTS))
            .withWaitStrategy(Wait.forListeningPorts())
            .withLabels(testContainerOwnerLabels())
            .start();
    }

    function connect(port: number, password = database.password, container = postgres) {
        return new Client({
            host: container.getHost(),
            port,
            user: database.username,
            password,
            database: database.databaseName,
        });
    }

    it("passes its readiness check once both pool modes answer", async () => {
        const check = spec.readiness?.command ?? [];
        expect(check).not.toEqual([]);
        expect((await pooler.exec(check, { user: String(spec.user?.uid) })).exitCode).toBe(0);
    });

    it.each(Object.entries(POOLER_PORTS))("lets the App's role in through %s pooling", async (_mode, port) => {
        const client = connect(pooler.getMappedPort(port), database.password, pooler);
        await client.connect();
        try {
            const { rows } = await client.query("SELECT current_user AS who, 1 + 1 AS sum");
            expect(rows).toEqual([{ who: database.username, sum: 2 }]);
        } finally {
            await client.end();
        }
    });

    /** The pooled database as the control plane knows it, running, its SQL run in the container as its Agent would. */
    async function pooledApp(container = postgres) {
        const db = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("pooled");
        const { project, environment } = await createTestProjectAndEnvironment("Pooled", organization.id, compute.id);
        const server = await db.computeNode.create({
            data: {
                computeId: compute.id,
                name: "server-1",
                status: "ACTIVE",
                identityPublicKey: "ed25519:test",
                sealingPublicKey: "age1test",
                roles: ["general", "database"],
            },
        });
        await db.app.create({
            data: {
                id: APP_ID,
                name: "db",
                appType: "POSTGRES",
                connectionPooling: true,
                projectId: project.id,
                environmentId: environment.id,
                encryptedVariables: EnvVarUtils.encrypt({
                    POSTGRES_USER: database.username,
                    POSTGRES_PASSWORD: database.password,
                    POSTGRES_DB: database.databaseName,
                }),
                appPorts: { create: [{ port: 5432 }] },
                replicaRows: {
                    create: { id: "r-db-1", environmentId: environment.id, serverId: server.id, ready: true },
                },
            },
        });
        vi.spyOn(postgresExecService, "run").mockImplementation((_app, sql) =>
            inPostgres('psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$0"', sql, container),
        );
        return {
            organizationId: organization.id,
            computeId: compute.id,
            environmentId: environment.id,
            serverId: server.id,
        };
    }

    async function inPostgres(script: string, argument = "", container = postgres) {
        const { output, exitCode } = await container.exec(["sh", "-ec", script, argument]);
        if (exitCode !== 0) throw new Error(output);
        return output.trim();
    }

    async function answersThrough(port: number, through = pooler) {
        const client = connect(through.getMappedPort(port), database.password, through);
        client.on("error", () => undefined);
        try {
            await client.connect();
            const { rows } = await client.query("SELECT current_user AS who");
            return rows[0].who as string;
        } catch (error) {
            return (error as Error).message;
        } finally {
            await client.end().catch(() => undefined);
        }
    }

    it("lets clients in again by itself after a restore of a dump, which brings no grants back", async () => {
        const { organizationId, computeId } = await pooledApp();
        await pooledDatabasesService.prepareChanged();
        for (const port of Object.values(POOLER_PORTS)) expect(await answersThrough(port)).toBe(database.username);

        // As the backup runner restores one (backup-runner/internal/engine/plan.go).
        const signIn = '-U "$POSTGRES_USER" -d "$POSTGRES_DB"';
        await inPostgres(`pg_dump -Fc ${signIn} -f /tmp/backup`);
        await inPostgres(
            `psql ${signIn} -v ON_ERROR_STOP=1 -qc 'DROP SCHEMA pgbouncer CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public'`,
        );
        await inPostgres(
            `pg_restore -Fc ${signIn} --clean --if-exists --no-owner --no-acl --exit-on-error /tmp/backup`,
        );
        for (const port of Object.values(POOLER_PORTS))
            expect(await answersThrough(port)).toContain("bouncer config error");

        await ctx.getDataAccess().client.restoreRun.create({
            data: { organizationId, computeId, targetAppId: APP_ID, status: "COMPLETED", finishedAt: new Date() },
        });
        await pooledDatabasesService.prepareChanged();

        for (const port of Object.values(POOLER_PORTS))
            await expect.poll(() => answersThrough(port), { timeout: 15_000 }).toBe(database.username);
    });

    it("lets clients in again by itself after a point-in-time restore and its Undo, to data older than the pooling", async () => {
        const swapping = await new Network().start();
        onTestFinished(() => swapping.stop().then(() => undefined));
        const live = await new GenericContainer(POSTGRES_IMAGE)
            .withNetwork(swapping)
            .withNetworkAliases(database.hostname)
            .withUser("postgres")
            .withEnvironment({
                POSTGRES_USER: database.username,
                POSTGRES_DB: database.databaseName,
                PGPASSWORD: database.password,
            })
            .withEntrypoint(["sleep", "infinity"])
            .withLabels(testContainerOwnerLabels())
            .start();
        onTestFinished(() => live.stop().then(() => undefined));
        const inLive = (script: string, argument?: string) => inPostgres(script, argument, live);
        const sql = (query: string) => inLive('psql -X -v ON_ERROR_STOP=1 -U shop -d shop -Atc "$0"', query);
        const start = "pg_ctl -D /tmp/live -l /tmp/log -w start > /dev/null";
        await inLive(
            `echo "$PGPASSWORD" > /tmp/password && mkdir /tmp/archive
            initdb -D /tmp/live -U shop --pwfile=/tmp/password --auth=scram-sha-256 > /dev/null
            echo 'host all all all scram-sha-256' >> /tmp/live/pg_hba.conf
            printf "%s\\n" "listen_addresses = '*'" 'archive_mode = on' "archive_command = 'cp %p /tmp/archive/%f'" >> /tmp/live/postgresql.conf
            ${start}
            createdb -U shop shop
            pg_basebackup -U shop -D /tmp/base --checkpoint=fast`,
        );
        const restoredTo = await sql("SELECT now()");
        await sql("CREATE TABLE written_later (id int)");
        await sql("SELECT pg_switch_wal()");

        const { organizationId, computeId, environmentId, serverId } = await pooledApp(live);
        const through = await startPooler(swapping);
        onTestFinished(() => through.stop().then(() => undefined));
        const client = ctx.getDataAccess().client;
        let restores = 0;
        /** As a restore swaps the database's Volume while its Replica is stopped, then starts a new one. */
        const swap = async (data: string) => {
            await inLive(`pg_ctl -D /tmp/live -m fast -w stop > /dev/null && mv /tmp/live /tmp/saved-${++restores}
                ${data}
                ${start}
                until [ "$(psql -U shop -d shop -Atc 'SELECT pg_is_in_recovery()')" = f ]; do sleep 0.2; done`);
            await client.restoreRun.create({
                data: { organizationId, computeId, targetAppId: APP_ID, status: "COMPLETED", finishedAt: new Date() },
            });
            await client.replica.deleteMany({ where: { appId: APP_ID } });
            await client.replica.create({
                data: { id: `r-restored-${restores}`, appId: APP_ID, environmentId, serverId, ready: true },
            });
        };
        const pointInTime = `cp -a /tmp/base /tmp/live
            printf "%s\\n" "restore_command = 'cp /tmp/archive/%f %p'" "recovery_target_time = '${restoredTo}'" "recovery_target_action = 'promote'" >> /tmp/live/postgresql.auto.conf
            touch /tmp/live/recovery.signal`;
        const undo = "mv /tmp/saved-1 /tmp/live";
        const answers = () => answersThrough(POOLER_PORTS.transaction, through);
        const repaired = async () => {
            expect(await answers()).not.toBe(database.username);
            await pooledDatabasesService.prepareChanged();
            await expect.poll(answers, { timeout: 30_000 }).toBe(database.username);
        };

        await swap(pointInTime);
        expect(await sql("SELECT to_regclass('written_later') IS NULL")).toBe("t");
        await repaired();
        // What was saved before that restore has no pooling either.
        await swap(undo);
        expect(await sql("SELECT to_regclass('written_later') IS NULL")).toBe("f");
        await repaired();
    }, 180_000);

    it("holds the transaction pool's queries while the database restarts, and fails none", async () => {
        const holding = await startPooler();
        onTestFinished(() => holding.stop().then(() => undefined));
        const client = connect(holding.getMappedPort(POOLER_PORTS.transaction), database.password, holding);
        await client.connect();
        onTestFinished(() => client.end());
        const startedAt = async () => {
            const { rows } = await client.query("SELECT pg_postmaster_start_time() AS at");
            return (rows[0].at as Date).getTime();
        };
        // Every restart of the database holds, not only the first.
        for (const _restart of ["first", "second"]) {
            const before = await startedAt();
            const held = await holding.exec(HOLD_COMMAND, { user: String(spec.user?.uid) });
            expect(held.exitCode).toBe(0);
            // Asked while the database still runs, and answered by the one that started after it.
            const [answered] = await Promise.all([startedAt(), postgres.restart()]);
            expect(answered).toBeGreaterThan(before);
        }
    }, 90_000);

    it("refuses a wrong password", async () => {
        const client = connect(pooler.getMappedPort(POOLER_PORTS.transaction), "not-the-password", pooler);
        await expect(client.connect()).rejects.toThrow(/authentication failed/);
        await client.end().catch(() => undefined);
    });

    it("ends with an error when one of its PgBouncers dies, so the Agent starts it again", async () => {
        const crashing = await startPooler();
        await crashing.exec(["/bin/bash", "-c", KILL_SESSION_POOL]);
        expect(await exitCode(crashing)).not.toBe(0);
        await crashing.stop();
    });

    it.each([
        ["after a query", true],
        ["before its first query", false],
    ])("keeps a session held through the session port %s until its client ends it", async (_when, queried) => {
        const stopping = await startPooler();
        const session = connect(stopping.getMappedPort(POOLER_PORTS.session), database.password, stopping);
        await session.connect();
        if (queried) await session.query("SELECT 1");
        await stopping.exec(["/bin/bash", "-c", `kill -${spec.stopSignal?.replace("SIG", "")} 1`]);
        // Its shutdown has begun once it takes no new session.
        await vi.waitFor(
            async () => {
                const probe = connect(stopping.getMappedPort(POOLER_PORTS.session), database.password, stopping);
                probe.on("error", () => undefined);
                const refused = await probe.connect().then(
                    () => false,
                    () => true,
                );
                await probe.end().catch(() => undefined);
                expect(refused).toBe(true);
            },
            { timeout: 10_000, interval: 200 },
        );
        const { rows } = await session.query("SELECT 2 AS two");
        expect(rows).toEqual([{ two: 2 }]);
        await session.end();
        expect(await exitCode(stopping)).toBe(0);
        await stopping.stop();
    });

    it("stops cleanly on its stop signal", async () => {
        const stopping = await startPooler();
        await stopping.exec(["/bin/bash", "-c", `kill -${spec.stopSignal?.replace("SIG", "")} 1`]);
        expect(await exitCode(stopping)).toBe(0);
        await stopping.stop();
    });
});

/** Kills the session pool's PgBouncer, found by its command line (the image has no pgrep). */
const KILL_SESSION_POOL = [
    "for process in /proc/[0-9]*; do",
    '  [ "$(tr "\\0" " " < "$process/cmdline" 2>/dev/null)" = "pgbouncer /etc/pgbouncer/session.ini " ] && kill -KILL "$(basename "$process")"',
    "done; true",
].join("\n");

async function exitCode(container: StartedTestContainer) {
    const client = await getContainerRuntimeClient();
    const { StatusCode } = (await client.container.getById(container.getId()).wait()) as { StatusCode: number };
    return StatusCode;
}

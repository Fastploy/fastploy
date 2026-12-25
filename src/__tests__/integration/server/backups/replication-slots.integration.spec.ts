import { setTimeout } from "node:timers/promises";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import { POSTGRES_IMAGE } from "@/__tests__/volume-image.utils";
import postgresExecService from "@/server/apps/postgres-exec.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import postgresWalStreamService from "@/server/backups/postgres-wal-stream.service";
import { walSlotName } from "@/server/backups/postgres-wal-stream.utils";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

const baseSlotName = (policyId: string) => `fp_base_${policyId.replaceAll("-", "")}`;

/**
 * The replication slots of Continuous PostgreSQL schedules, in a real PostgreSQL that the services reach as its Agent
 * would run their SQL. A slot left behind keeps WAL until the database's Volume is full.
 */
describe("The replication slots of Continuous Backups", () => {
    const ctx = createPrismaTestContext("replication-slots");
    const db = () => ctx.getDataAccess().client;
    let postgres: StartedTestContainer;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeAll(async () => {
        postgres = await new GenericContainer(POSTGRES_IMAGE)
            .withEnvironment({ POSTGRES_USER: "app", POSTGRES_PASSWORD: "secret", POSTGRES_DB: "app" })
            .withCommand(["postgres", "-c", "wal_level=replica"])
            .withWaitStrategy(Wait.forSuccessfulCommand("pg_isready -h 127.0.0.1 -U app"))
            .withLabels(testContainerOwnerLabels())
            .start();
    }, 180_000);
    afterAll(async () => {
        await postgres?.stop();
        await closeListenConnection();
    });
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "replication-slots-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "replication-slots-integration-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await psql("SELECT pg_terminate_backend(active_pid, 5000) FROM pg_replication_slots WHERE active");
        await psql("SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots");
        await fake?.close();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    async function psql(sql: string) {
        const { output, exitCode } = await postgres.exec([
            "psql",
            "-X",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            "app",
            "-d",
            "app",
            "-Atc",
            sql,
        ]);
        if (exitCode !== 0) throw new Error(output);
        return output.trim();
    }
    const slots = async () => (await psql("SELECT slot_name FROM pg_replication_slots ORDER BY slot_name")).split("\n");
    /** As the runner makes it (backup-runner's ensureWALSlot). */
    const makeSlot = (name: string) => psql(`SELECT pg_create_physical_replication_slot('${name}', true)`);

    /** As a stream reads it. */
    async function receive(slot: string) {
        await postgres.exec([
            "sh",
            "-c",
            `mkdir -p /tmp/${slot} && (setsid pg_receivewal -U app -D /tmp/${slot} --slot=${slot} --no-loop > /dev/null 2>&1 &)`,
        ]);
        await expect
            .poll(() => psql(`SELECT active FROM pg_replication_slots WHERE slot_name = '${slot}'`), {
                timeout: 30_000,
            })
            .toBe("t");
    }

    /** A PostgreSQL database with Continuous Backups, `running` or never started. */
    async function seed({ running = true } = {}) {
        fake = await startFakeAgent();
        const [server] = fake.servers as [(typeof fake.servers)[0]];
        const { organizationId, id: computeId } = await db().compute.findUniqueOrThrow({
            where: { id: fake.computeId },
        });
        const { project, environment } = await createTestProjectAndEnvironment("Slots", organizationId, computeId);
        const app = await db().app.create({
            data: {
                name: "ledger",
                appType: "POSTGRES",
                projectId: project.id,
                environmentId: environment.id,
                containerImageSource: "postgres:18.7",
                encryptedVariables: EnvVarUtils.encrypt({
                    POSTGRES_USER: "app",
                    POSTGRES_PASSWORD: "secret",
                    POSTGRES_DB: "app",
                }),
                appPorts: { create: [{ port: 5432 }] },
            },
        });
        const start = () =>
            db().replica.create({
                data: {
                    id: "r-ledger-1",
                    appId: app.id,
                    environmentId: environment.id,
                    serverId: server.id,
                    ready: true,
                },
            });
        if (running) await start();
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId,
                name: "Backups",
                bucketName: "backups",
                endpoint: "https://s3.example.com",
                region: "us-east-1",
                roleArn: "arn:aws:iam::123456789012:role/backups",
                encryptedAccessKeyId: CryptoUtils.encrypt("access"),
                encryptedSecretKey: CryptoUtils.encrypt("secret"),
            },
        });
        const schedule = () =>
            db().backupPolicy.create({
                data: {
                    organizationId,
                    computeId,
                    environmentId: environment.id,
                    appId: app.id,
                    storageConnectionId: storage.id,
                    name: "ledger continuous backups",
                    kind: "POSTGRES_PHYSICAL",
                    databaseEngine: "POSTGRESQL",
                    databaseVersion: "18.7",
                    schedule: "0 3 * * *",
                    encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
                },
            });
        const policy = await schedule();
        vi.spyOn(postgresExecService, "run").mockImplementation((_app, sql) => psql(sql));
        const streams = () => db().replica.count({ where: { backupPolicyId: policy.id } });
        return { organizationId, computeId, app, storage, policy, schedule, start, streams };
    }

    it("goes with a deleted schedule, although the worker's pass runs while the schedule is being deleted", async () => {
        const { organizationId, policy, streams } = await seed();
        await postgresWalStreamService.reconcile(policy.id);
        await makeSlot(walSlotName(policy.id));
        let passed = false;
        vi.mocked(postgresExecService.run).mockImplementation(async (_app, sql) => {
            const output = await psql(sql);
            if (!passed) {
                passed = true;
                await postgresWalStreamService.reconcile(policy.id);
            }
            return output;
        });

        await backupPolicyService.delete(organizationId, policy.id);

        expect(passed).toBe(true);
        expect(await streams()).toBe(0);
        expect(await slots()).toEqual([""]);
    });

    it("is taken from the stream that still reads it", async () => {
        const { organizationId, policy } = await seed();
        const slot = walSlotName(policy.id);
        await makeSlot(slot);
        await receive(slot);

        await backupPolicyService.setEnabled(organizationId, policy.id, false);

        expect(await slots()).toEqual([""]);
    });

    it("goes with a schedule that is saved turned off, as the dashboard and the API save it", async () => {
        const { organizationId, app, storage, policy, streams } = await seed();
        await postgresWalStreamService.reconcile(policy.id);
        await makeSlot(walSlotName(policy.id));

        await backupPolicyService.save(organizationId, {
            id: policy.id,
            appId: app.id,
            storageConnectionId: storage.id,
            name: policy.name,
            kind: "POSTGRES_PHYSICAL",
            schedule: policy.schedule,
            enabled: false,
            retentionMode: "COUNT",
            retentionCount: 7,
        });

        expect(await streams()).toBe(0);
        expect(await slots()).toEqual([""]);
    });

    it("goes at the worker's next pass when a stream or base Backup that was still running made it again", async () => {
        const { organizationId, policy } = await seed();
        await backupPolicyService.delete(organizationId, policy.id);
        await makeSlot(walSlotName(policy.id));
        await makeSlot(baseSlotName(policy.id));

        await postgresWalStreamService.dropLeftSlots();

        expect(await slots()).toEqual([""]);
    });

    it("goes once the database runs again when its schedule went while it was stopped", async () => {
        const { organizationId, policy } = await seed();
        await makeSlot(walSlotName(policy.id));
        await db().replica.update({ where: { id: "r-ledger-1" }, data: { ready: false } });
        vi.mocked(postgresExecService.run).mockRejectedValueOnce(new Error("Start ledger and try again."));

        await backupPolicyService.delete(organizationId, policy.id);
        await postgresWalStreamService.dropLeftSlots();
        expect(await slots()).toEqual([walSlotName(policy.id)]);

        await db().replica.update({ where: { id: "r-ledger-1" }, data: { ready: true } });
        await postgresWalStreamService.dropLeftSlots();
        expect(await slots()).toEqual([""]);
    });

    it("asks no database of a Compute that cannot be reached", async () => {
        const { policy } = await seed();
        await makeSlot(walSlotName(policy.id));
        await db().compute.updateMany({ data: { status: "UNREACHABLE" } });
        vi.mocked(postgresExecService.run).mockClear();

        await postgresWalStreamService.dropLeftSlots();

        expect(postgresExecService.run).not.toHaveBeenCalled();
    });

    it("is dropped only while its schedule can't be turned on, whose stream would lose it", async () => {
        const { organizationId, policy, streams } = await seed();
        await db().backupPolicy.update({ where: { id: policy.id }, data: { enabled: false } });
        await makeSlot(walSlotName(policy.id));
        const deciding = Promise.withResolvers<void>();
        const decided = Promise.withResolvers<void>();
        const enabledAtDrop: boolean[] = [];
        vi.mocked(postgresExecService.run).mockImplementation(async (_app, sql) => {
            if (sql.includes("pg_drop_replication_slot")) {
                decided.resolve();
                await deciding.promise;
                enabledAtDrop.push((await db().backupPolicy.findUniqueOrThrow({ where: { id: policy.id } })).enabled);
            }
            return psql(sql);
        });

        const dropping = postgresWalStreamService.dropLeftSlots();
        await decided.promise;
        const turnedOn = backupPolicyService.setEnabled(organizationId, policy.id, true);
        // Long enough for a schedule that nothing holds back to be on.
        await Promise.race([turnedOn, setTimeout(1_500)]);
        deciding.resolve();
        await Promise.all([dropping, turnedOn]);

        expect(enabledAtDrop).toEqual([false]);
        expect(await streams()).toBe(1);
        await makeSlot(walSlotName(policy.id));
        await postgresWalStreamService.dropLeftSlots();
        expect(await slots()).toEqual([walSlotName(policy.id)]);
    });

    it("stays when its schedule is turned on before the worker holds the App", async () => {
        const { organizationId, app, policy } = await seed();
        await db().backupPolicy.update({ where: { id: policy.id }, data: { enabled: false } });
        await makeSlot(walSlotName(policy.id));
        const holding = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const turnedOn = appDeploymentService.withAppLock(app.id, async () => {
            held.resolve();
            await holding.promise;
            await backupPolicyService.setEnabled(organizationId, policy.id, true);
        });
        await held.promise;

        const dropping = postgresWalStreamService.dropLeftSlots();
        await vi.waitFor(() => expect(postgresExecService.run).toHaveBeenCalled(), { timeout: 10_000 });
        // Long enough for a pass that nothing holds back to drop the slot.
        await setTimeout(1_000);
        holding.resolve();
        await Promise.all([turnedOn, dropping]);

        expect(await slots()).toEqual([walSlotName(policy.id)]);
    });

    it("goes when a Volume Backup of another database brought it, unless something reads it", async () => {
        const { policy } = await seed();
        await db().backupPolicy.delete({ where: { id: policy.id } });
        const foreign = walSlotName("22222222-2222-4222-8222-222222222222");
        const read = walSlotName("33333333-3333-4333-8333-333333333333");
        for (const slot of [foreign, baseSlotName("22222222-2222-4222-8222-222222222222"), read]) await makeSlot(slot);
        await receive(read);

        await postgresWalStreamService.dropLeftSlots();

        expect(await slots()).toEqual([read]);
        expect(await psql("SELECT active FROM pg_replication_slots")).toBe("t");
    });

    it("stays while its schedule is on or its base Backup runs, and so does every slot Fastploy did not make", async () => {
        const { organizationId, computeId, policy, schedule } = await seed();
        const deleted = await schedule();
        await db().backupPolicy.update({
            where: { id: deleted.id },
            data: { enabled: false, deletedAt: new Date() },
        });
        const run = await db().backupRun.create({
            data: { organizationId, computeId, policyId: deleted.id, activeKey: deleted.id, status: "RUNNING" },
        });
        const kept = [walSlotName(policy.id), baseSlotName(policy.id), "fp_wal_replica", "standby"];
        for (const slot of [...kept, walSlotName(deleted.id), baseSlotName(deleted.id)]) await makeSlot(slot);

        await postgresWalStreamService.dropLeftSlots();
        expect(await slots()).toEqual([...kept, baseSlotName(deleted.id)].sort());

        await db().backupRun.update({ where: { id: run.id }, data: { activeKey: null, status: "COMPLETED" } });
        await postgresWalStreamService.dropLeftSlots();
        expect(await slots()).toEqual([...kept].sort());
    });

    it.each([
        [
            "turned off",
            (organizationId: string, id: string) => backupPolicyService.setEnabled(organizationId, id, false),
        ],
        ["deleted", (organizationId: string, id: string) => backupPolicyService.delete(organizationId, id)],
    ])("lets a schedule be %s before the database's first start, which then starts no Backup", async (_how, stop) => {
        const { organizationId, policy, start, streams } = await seed({ running: false });
        vi.mocked(postgresExecService.run).mockRestore();

        await stop(organizationId, policy.id);

        expect(await db().backupPolicy.findUniqueOrThrow({ where: { id: policy.id } })).toMatchObject({
            enabled: false,
        });
        await start();
        await postgresWalStreamService.tidy();
        expect(await streams()).toBe(0);
        expect(await db().backupRun.count()).toBe(0);
    });
});

const mocks = vi.hoisted(() => ({
    appFindMany: vi.fn(),
    policyFindFirst: vi.fn(),
    policyFindUnique: vi.fn(),
    policyFindMany: vi.fn(),
    policyUpdate: vi.fn(),
    replicaFindFirst: vi.fn(),
    replicaFindMany: vi.fn(),
    replicaCreate: vi.fn(),
    replicaDeleteMany: vi.fn(),
    replicaUpdateMany: vi.fn(),
    getApp: vi.fn(),
    exec: vi.fn(),
    keepSpec: vi.fn(),
    publish: vi.fn(),
    publishNet: vi.fn(),
    seal: vi.fn(),
    startGenerationBase: vi.fn(),
    deliverCredentials: vi.fn(),
}));

vi.mock("../adapters/db.client", () => {
    const client = {
        app: { findMany: mocks.appFindMany },
        backupPolicy: {
            findFirst: mocks.policyFindFirst,
            findUnique: mocks.policyFindUnique,
            findMany: mocks.policyFindMany,
            update: mocks.policyUpdate,
        },
        replica: {
            findFirst: mocks.replicaFindFirst,
            findMany: mocks.replicaFindMany,
            create: mocks.replicaCreate,
            deleteMany: mocks.replicaDeleteMany,
            updateMany: mocks.replicaUpdateMany,
        },
        $transaction: (task: (tx: unknown) => Promise<unknown>) => task(client),
    };
    return { default: { client } };
});
vi.mock("../utils/keyed-queue.utils", () => ({
    KeyedQueue: class {
        run<T>(_key: string, task: () => Promise<T>) {
            return task();
        }
    },
}));
vi.mock("../apps/app.service", () => ({ default: { getExtendedForExecution: mocks.getApp } }));
vi.mock("../apps/postgres-exec.service", () => ({ default: { run: mocks.exec } }));
vi.mock("../runtime/workload-desired.service", () => ({
    default: { keepSpec: mocks.keepSpec, publish: mocks.publish },
}));
vi.mock("../runtime/net-config.service", () => ({ default: { publishForEnvironment: mocks.publishNet } }));
vi.mock("../runtime/sealed-artifact.service", () => ({ default: { sealForReplica: mocks.seal } }));
vi.mock("./backup-execution.service", () => ({ default: { startGenerationBase: mocks.startGenerationBase } }));
vi.mock("../compute/compute-credentials.service", () => ({ default: { deliver: mocks.deliverCredentials } }));
vi.mock("../utils/crypto.utils", () => ({ CryptoUtils: { decrypt: (value: string) => value } }));
vi.mock("node:timers/promises", () => ({ setTimeout: () => Promise.resolve() }));

import { ServiceException } from "@/shared/model/service.exception.model";
import postgresWalStreamService, { WAL_STREAM_HANDOVER_MS } from "./postgres-wal-stream.service";

const policy = {
    id: "11111111-1111-4111-8111-111111111111",
    organizationId: "organization-1",
    computeId: "compute-1",
    environmentId: "environment-1",
    appId: "app-1",
    kind: "POSTGRES_PHYSICAL",
    enabled: true,
    deletedAt: null,
    databaseVersion: "18",
    encryptedRecoveryKey: "recovery-key",
    walUpload: "EVERY_5_SECONDS",
    walGeneration: 1,
    walGenerationAt: null,
};

// Placing a stream, its spec, the gate after a restore and the next generation: postgres-continuous-backups.integration.spec.ts.
// The slots in a real PostgreSQL: replication-slots.integration.spec.ts.
describe("PostgresWalStreamService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `runner@sha256:${"a".repeat(64)}`);
        mocks.policyFindUnique.mockResolvedValue(policy);
        mocks.policyFindMany.mockResolvedValue([]);
        mocks.replicaFindMany.mockResolvedValue([]);
        mocks.replicaFindFirst.mockResolvedValue(null);
        mocks.getApp.mockResolvedValue({
            id: "app-1",
            appType: "POSTGRES",
            project: { organizationId: "organization-1" },
            environment: { computeId: "compute-1" },
            variables: { POSTGRES_DB: "app", POSTGRES_USER: "app", POSTGRES_PASSWORD: "secret" },
            appPorts: [{ port: 5432 }],
        });
        mocks.keepSpec.mockResolvedValue("spec-hash");
        mocks.seal.mockResolvedValue("sealed-hash");
        mocks.startGenerationBase.mockResolvedValue(undefined);
        mocks.deliverCredentials.mockResolvedValue([]);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("moves the stream to the database's new Server, the old one uploading what it holds until its handover", async () => {
        mocks.replicaFindFirst
            .mockResolvedValueOnce({ serverId: "server-2" }) // the database's Server
            .mockResolvedValueOnce(null); // no stream of this spec runs there
        mocks.replicaFindMany.mockResolvedValueOnce([
            { id: "r-old-here", serverId: "server-2", desiredState: "RUN" },
            { id: "r-old-there", serverId: "server-1", desiredState: "RUN" },
        ]);

        await postgresWalStreamService.reconcile(policy.id);

        expect(mocks.replicaCreate).toHaveBeenCalledWith({
            data: expect.objectContaining({ role: "BACKUP", backupPolicyId: policy.id, serverId: "server-2" }),
        });
        expect(mocks.replicaDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["r-old-here"] } } });
        expect(mocks.replicaUpdateMany).toHaveBeenCalledWith({
            where: { id: { in: ["r-old-there"] }, desiredState: "RUN" },
            data: { desiredState: "DRAIN", drainingAt: expect.any(Date) },
        });
        expect(new Set(mocks.publish.mock.lastCall?.[0])).toEqual(new Set(["server-2", "server-1"]));
        expect(mocks.publishNet).toHaveBeenCalledWith("environment-1");
        expect(mocks.deliverCredentials).toHaveBeenCalledWith("compute-1");
    });

    it("places a stream even when its credential cannot be delivered yet, which the hourly rotation then does", async () => {
        mocks.replicaFindFirst.mockResolvedValueOnce({ serverId: "server-1" }).mockResolvedValueOnce(null);
        mocks.deliverCredentials.mockRejectedValueOnce(new Error("storage down"));

        await postgresWalStreamService.reconcile(policy.id);

        expect(mocks.replicaCreate).toHaveBeenCalled();
        expect(mocks.publish).toHaveBeenCalledWith(["server-1"]);
    });

    it("keeps a stream of the current spec, and starts none for a database that runs nowhere", async () => {
        mocks.replicaFindFirst.mockResolvedValueOnce({ serverId: "server-1" }).mockResolvedValueOnce({ id: "r-1" });
        await postgresWalStreamService.reconcile(policy.id);
        mocks.replicaFindFirst.mockResolvedValueOnce(null);
        await postgresWalStreamService.reconcile(policy.id);

        expect(mocks.replicaCreate).not.toHaveBeenCalled();
        expect(mocks.publish).not.toHaveBeenCalled();
        expect(mocks.publishNet).not.toHaveBeenCalled();
        expect(mocks.deliverCredentials).not.toHaveBeenCalled();
    });

    it("streams a new WAL generation only from a database Replica started since it began", async () => {
        const generationAt = new Date("2026-12-08T12:00:00Z");
        mocks.policyFindUnique.mockResolvedValueOnce({ ...policy, walGeneration: 2, walGenerationAt: generationAt });
        await postgresWalStreamService.reconcile(policy.id);
        expect(mocks.replicaFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    appId: "app-1",
                    role: "APP",
                    desiredState: "RUN",
                    ready: true,
                    createdAt: { gt: generationAt },
                },
            }),
        );
        expect(mocks.replicaCreate).not.toHaveBeenCalled();

        await postgresWalStreamService.reconcile(policy.id);
        expect(mocks.replicaFindFirst).toHaveBeenLastCalledWith(
            expect.objectContaining({ where: { appId: "app-1", role: "APP", desiredState: "RUN" } }),
        );
    });

    it("forgets a stream whose spec could not be sealed, so the next pass starts it again", async () => {
        mocks.replicaFindFirst.mockResolvedValueOnce({ serverId: "server-1" }).mockResolvedValueOnce(null);
        mocks.seal.mockRejectedValueOnce(new Error("no sealing key"));

        await expect(postgresWalStreamService.reconcile(policy.id)).rejects.toThrow("no sealing key");
        const [{ data }] = mocks.replicaCreate.mock.calls[0];
        expect(mocks.replicaDeleteMany).toHaveBeenCalledWith({ where: { id: data.id } });
    });

    it("removes the stream of a policy turned off", async () => {
        mocks.policyFindUnique.mockResolvedValueOnce({ ...policy, enabled: false });
        mocks.replicaFindMany.mockResolvedValueOnce([
            { id: "r-1", serverId: "server-1", environmentId: "environment-1" },
        ]);
        await postgresWalStreamService.reconcile(policy.id);
        expect(mocks.replicaDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["r-1"] } } });
        expect(mocks.publish).toHaveBeenCalledWith(["server-1"]);
    });

    it("drops the left slots of every database that answers, past one that does not", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());
        mocks.appFindMany.mockResolvedValueOnce([{ id: "app-down" }, { id: "app-1" }]);
        const failure = new ServiceException("PostgreSQL did not answer.");
        mocks.exec
            .mockRejectedValueOnce(failure)
            .mockResolvedValueOnce("standby\nfp_wal_11111111111141118111111111111111");
        mocks.policyFindFirst.mockResolvedValueOnce({ ...policy, enabled: false, runs: [] });

        await postgresWalStreamService.dropLeftSlots();

        expect(warn).toHaveBeenCalledWith(expect.any(String), { appId: "app-down", error: failure });
        expect(mocks.policyFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: policy.id, appId: "app-1" } }),
        );
        expect(mocks.exec).toHaveBeenCalledTimes(3);
        expect(mocks.exec.mock.calls[2]?.[1]).toContain(
            "pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = 'fp_wal_11111111111141118111111111111111'",
        );
    });

    it("stops streams of policies that no longer stream and handed-over streams once their handover passed", async () => {
        const now = new Date("2026-12-08T12:00:00Z");
        mocks.policyFindMany.mockResolvedValueOnce([{ id: policy.id }]);
        const handedOverAt = new Date(now.getTime() - WAL_STREAM_HANDOVER_MS);
        const stillHandingOver = new Date(now.getTime() - WAL_STREAM_HANDOVER_MS + 1000);
        mocks.replicaFindMany
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
                {
                    id: "r-gone",
                    backupPolicyId: "policy-gone",
                    serverId: "server-1",
                    environmentId: "environment-1",
                    desiredState: "RUN",
                    drainingAt: null,
                },
                {
                    id: "r-done",
                    backupPolicyId: policy.id,
                    serverId: "server-1",
                    environmentId: "environment-1",
                    desiredState: "DRAIN",
                    drainingAt: handedOverAt,
                },
                {
                    id: "r-busy",
                    backupPolicyId: policy.id,
                    serverId: "server-3",
                    environmentId: "environment-1",
                    desiredState: "DRAIN",
                    drainingAt: stillHandingOver,
                },
            ])
            .mockResolvedValueOnce([{ id: "r-gone", serverId: "server-1", environmentId: "environment-1" }]);
        mocks.replicaFindFirst.mockResolvedValue(null);

        await postgresWalStreamService.tidy(now);

        expect(mocks.replicaDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["r-gone"] } } });
        expect(mocks.replicaDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["r-done"] } } });
        expect(mocks.replicaDeleteMany).not.toHaveBeenCalledWith({
            where: { id: { in: expect.arrayContaining(["r-busy"]) } },
        });
    });

    it("starts the next WAL generation once for a stream that ended at a WAL gap, and removes that stream", async () => {
        const now = new Date("2026-12-08T12:00:00Z");
        const gapped = { id: "r-gap", backupPolicyId: policy.id };
        mocks.replicaFindMany.mockImplementation(async ({ where }) => (where.lastExitOutput ? [gapped] : []));
        mocks.replicaUpdateMany.mockResolvedValueOnce({ count: 1 });
        vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await postgresWalStreamService.tidy(now);

        expect(mocks.replicaFindMany).toHaveBeenCalledWith({
            where: { role: "BACKUP", desiredState: "RUN", lastExitOutput: { contains: '"errorCode":"WAL_GAP"' } },
            select: { id: true, backupPolicyId: true },
        });
        expect(mocks.replicaUpdateMany).toHaveBeenCalledWith({
            where: { id: "r-gap", desiredState: "RUN" },
            data: { desiredState: "DRAIN" },
        });
        expect(mocks.policyUpdate).toHaveBeenCalledWith({
            where: { id: policy.id },
            data: { walGeneration: { increment: 1 } },
        });

        mocks.policyUpdate.mockClear();
        mocks.replicaUpdateMany.mockResolvedValueOnce({ count: 0 });
        await postgresWalStreamService.tidy(now);
        expect(mocks.policyUpdate).not.toHaveBeenCalled();
    });

    it("starts the first Backup of a ready stream's generation, unless it has one or one started within the hour", async () => {
        const now = new Date("2026-12-08T12:00:00Z");
        const based = { ...policy, id: "policy-based", walGeneration: 1 };
        mocks.policyFindMany.mockImplementation(async ({ where }) =>
            where.OR ? [{ id: based.id }] : [{ id: policy.id }, { id: based.id }],
        );
        const ready = [{ backupPolicy: { ...policy, walGeneration: 2 } }, { backupPolicy: based }];
        mocks.replicaFindMany.mockImplementation(async ({ where }) => (where.ready ? ready : []));

        await postgresWalStreamService.tidy(now);

        expect(mocks.startGenerationBase).toHaveBeenCalledExactlyOnceWith("organization-1", policy.id);
        // One read for every schedule, each asked about the generation it streams.
        const asked = mocks.policyFindMany.mock.calls.flatMap(([{ where }]) => (where.OR ? [where.OR] : []));
        expect(asked).toEqual([
            [
                { id: policy.id, runs: { some: { artifact: expect.objectContaining({ walGeneration: 2 }) } } },
                { id: based.id, runs: { some: { artifact: expect.objectContaining({ walGeneration: 1 }) } } },
            ],
        ]);
    });
});

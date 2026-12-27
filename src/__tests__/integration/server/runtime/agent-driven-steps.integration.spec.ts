const mocks = vi.hoisted(() => ({ redeploy: vi.fn(), plan: vi.fn(), taskSpec: vi.fn() }));
// Starting the Apps again deploys them, which these specs only count.
vi.mock("@/server/deployments/redeploy-as-last-ran.utils", () => ({ redeployAsLastRan: mocks.redeploy }));

import { openTestSession } from "@/__tests__/agent-identity-test.utils";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { listenAsTheWorker } from "@/__tests__/worker-test.utils";
import databaseUpgradeService from "@/server/apps/database-upgrade.service";
import postgresPhysicalRestoreService from "@/server/backups/postgres-physical-restore.service";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import agentWorkService from "@/server/compute/agent-work.service";
import computeDecommissionService from "@/server/compute/compute-decommission.service";
import serverStorageService from "@/server/compute/server-storage.service";
import systemUpdateService from "@/server/compute/system-update.service";
import rolloutService from "@/server/runtime/rollout.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import volumeMoveService from "@/server/runtime/volume-move.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { AGENT_CAPABILITIES } from "@/shared/agent-protocol/v1/capabilities";
import type { AgentContainerStatus } from "@/shared/agent-protocol/v1/runtime";
import { cleanupZodModel, volumesCopyZodModel } from "@/shared/agent-protocol/v1/work";

const GIB = 1024 ** 3;
const KEPT = "moved-away";
const SENT = "a".repeat(64);
const COPIED = { sha256: SENT, rounds: 3, bytes: 4096, lastBytes: 512 };
/** Waits for the Agent's reports and their signals, never for a job: none is scheduled here. */
const EVENTUALLY = { timeout: 10_000 };

/** A storage report of a volume filesystem this large, listing these 3 GiB images. */
function report(sizeBytes: number, images: string[] = []): StorageReport {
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
        volumes: images.map((id) => ({
            id,
            sizeBytes: 3 * GIB,
            allocatedBytes: GIB,
            snapshots: 0,
            mounted: false,
        })),
        orphans: [],
        returned: [],
    };
}

/** Another process's copy of a service: only the rows and the locks in PostgreSQL are shared. */
const elsewhere = <Service extends object>(service: Service): Service =>
    new (service.constructor as new () => Service)();

/**
 * Restores, upgrades, Volume moves, Server removals and restarts against PostgreSQL, the real Agent handlers, a
 * FakeAgent and the worker's signals, without any of the worker's jobs: each step follows what the Agent reports, and
 * follows it once.
 */
describe("A step that waits for the Agent", () => {
    const ctx = createPrismaTestContext("agent-driven-steps");
    listenAsTheWorker();
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "agent-driven-steps-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "agent-driven-steps-integration-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        mocks.redeploy.mockResolvedValue(true);
        vi.spyOn(rolloutService, "stopAll").mockImplementation(async (appId) => {
            await db().replica.updateMany({ where: { appId }, data: { desiredState: "STOP" } });
        });
        vi.spyOn(postgresPhysicalRestoreService, "plan").mockImplementation(mocks.plan);
        vi.spyOn(postgresPhysicalRestoreService, "taskSpec").mockImplementation(mocks.taskSpec);
        vi.spyOn(postgresPhysicalRestoreService, "assertArchiveReaches").mockResolvedValue();
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        for (const mock of Object.values(mocks)) mock.mockReset();
    });

    const container = (id: string, app: string, environment: string, phase: "RUNNING" | "STOPPED") =>
        ({
            id,
            app,
            environment,
            phase,
            ready: phase === "RUNNING",
            restarts: 0,
            crashes: 0,
            startedAt: null,
            readySince: null,
            lastExit: null,
            message: null,
            ports: [],
            address: null,
        }) satisfies AgentContainerStatus;

    /** Connected Servers; an App with a 3 GiB Volume whose Replica runs on the first, as its Agent reported. */
    async function setup({ servers = 1, appType = "APP" } = {}) {
        fake = await startFakeAgent({ servers });
        for (const [index, server] of fake.servers.entries()) {
            await db().computeNode.update({
                where: { id: server.id },
                data: { roles: ["general", "database"], meshAddress: `10.192.41.${index + 4}/24`, schedulable: true },
            });
            await serverStorageService.recordReport(server.id, report(100 * GIB));
            // Volume operations end at once; a copy and a task run until the spec ends them.
            server.answer = (item) => {
                if (item.kind === "volume.snapshot")
                    return { state: "SUCCEEDED", data: { sizeBytes: GIB, blockedMicroseconds: 900 } };
                const runs = item.kind === "volumes.copy" || item.kind === "task.run";
                return { state: runs ? "RUNNING" : "SUCCEEDED" };
            };
        }
        const [server] = fake.servers;
        if (!server) throw new Error("a Server");
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "agent-driven-steps",
            organizationId,
            fake.computeId,
        );
        const app = await db().app.create({
            data: {
                name: "ledger",
                appType,
                postgresMajor: appType === "POSTGRES" ? 18 : null,
                projectId: project.id,
                environmentId: environment.id,
            },
        });
        const volume = await db().appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: "/data",
                size: 3 * 1024,
                imageSize: 3 * 1024,
                serverId: server.id,
                state: "READY",
            },
        });
        await db().replica.create({
            data: { id: "ledger-1", appId: app.id, environmentId: environment.id, serverId: server.id },
        });
        server.journal.containers.set("ledger-1", container("ledger-1", app.id, environment.id, "RUNNING"));
        expect((await server.report(server.journal.snapshot())).status).toBe(200);
        return { organizationId, computeId: fake.computeId, gatewayUrl: fake.gatewayUrl, server, app, volume };
    }

    type Setup = Awaited<ReturnType<typeof setup>>;

    /** The App's container stopped, which its Agent reports once. */
    async function stops({ server, app }: Setup) {
        const stopped = container("ledger-1", app.id, app.environmentId, "STOPPED");
        const sent = await server.report(server.journal.events([{ replica: "ledger-1", container: stopped }]));
        expect(sent.status).toBe(200);
    }

    const snapshotOf = ({ volume, server }: Setup, kind: string) =>
        db().volumeSnapshot.create({
            data: {
                name: `saved-${kind.toLowerCase().replace("_", "-")}`,
                volumeId: volume.id,
                handle: volume.handle,
                serverId: server.id,
                kind,
                state: "READY",
                sizeBytes: BigInt(GIB),
            },
        });

    const restoreRun = (id: string) => db().restoreRun.findUniqueOrThrow({ where: { id } });
    const upgradeRun = (id: string) => db().databaseUpgrade.findUniqueOrThrow({ where: { id } });

    /** A restore of a restore point, whose App is asked to stop. */
    async function restoring(made: Setup) {
        const point = await snapshotOf(made, "RESTORE_POINT");
        const restore = await volumeRestoreService.restoreSnapshot(made.organizationId, point.id);
        await expect.poll(async () => (await restoreRun(restore.id)).volumePhase, EVENTUALLY).toBe("STOPPING");
        return restore;
    }

    /** A PostgreSQL upgrade whose database is asked to stop. */
    const upgrading = ({ app, volume }: Setup) =>
        db().databaseUpgrade.create({
            data: {
                appId: app.id,
                activeAppId: app.id,
                volumeId: volume.id,
                kind: "UPGRADE",
                fromVersion: "18",
                toVersion: "19",
                phase: "STOPPING",
                replacementHandle: "upgraded",
            },
        });

    it("saves and swaps a restored Volume, and starts its Apps, once the Agent reports their containers stopped", async () => {
        const made = await setup();
        const restore = await restoring(made);
        expect(await db().volumeSnapshot.count({ where: { kind: "PRE_RESTORE" } })).toBe(0);

        await stops(made);

        await expect.poll(async () => (await restoreRun(restore.id)).appsStartedAt, EVENTUALLY).toBeInstanceOf(Date);
        expect(await restoreRun(restore.id)).toMatchObject({ status: "COMPLETED", volumePhase: "SWAPPED" });
        expect(await db().volumeSnapshot.count({ where: { kind: "PRE_RESTORE" } })).toBe(1);
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([made.app.id], "VolumeRestore", expect.any(Date));
    });

    it("restores a database to its latest data once it stopped, saving it first", async () => {
        const made = await setup({ appType: "POSTGRES" });
        const { organizationId, computeId, server, app, volume } = made;
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId,
                name: "Bucket",
                bucketName: "backups",
                endpoint: "https://storage.test",
                region: "auto",
                encryptedAccessKeyId: CryptoUtils.encrypt("access"),
                encryptedSecretKey: CryptoUtils.encrypt("secret"),
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId,
                computeId,
                environmentId: app.environmentId,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "Continuous backups",
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 3 * * *",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
            },
        });
        const { artifact } = await db().backupRun.create({
            data: {
                organizationId,
                computeId,
                policyId: policy.id,
                status: "COMPLETED",
                artifact: {
                    create: {
                        kind: "POSTGRES_PHYSICAL_FULL",
                        objectKey: "runs/full",
                        completedAt: new Date(),
                        timelineId: "1",
                        walEnd: "0/3000000",
                        codec: "ZSTD",
                        rawSizeBytes: BigInt(64 * 1024 ** 2),
                    },
                },
            },
            include: { artifact: true },
        });
        mocks.plan.mockResolvedValue({
            volumeId: volume.id,
            environmentId: app.environmentId,
            recoveryMode: "LATEST",
        });
        mocks.taskSpec.mockResolvedValue({ action: "PHYSICAL_RESTORE" });
        const restore = await volumeRestoreService.startPostgres(organizationId, artifact?.id ?? "", app.id, {
            mode: "LATEST",
        });
        await expect.poll(async () => (await restoreRun(restore.id)).volumePhase, EVENTUALLY).toBe("STOPPING");
        expect(server.operations("volume.snapshot")).toEqual([]);

        await stops(made);

        await expect.poll(() => server.operations("task.run").length, EVENTUALLY).toBe(1);
        const order = server.operations().map(({ kind }) => kind);
        expect(order.indexOf("task.run")).toBeGreaterThan(order.indexOf("volume.snapshot"));
        expect(await restoreRun(restore.id)).toMatchObject({ status: "RUNNING", volumePhase: "RESTORING" });
    });

    it("saves and copies a database being upgraded once the Agent reports it stopped", async () => {
        const made = await setup({ appType: "POSTGRES" });
        const { answer } = made.server;
        // The copy does not end: the upgrade would go on, fail for want of a database port, and delete what it saved.
        made.server.answer = (item) => (item.kind === "volume.clone" ? { state: "RUNNING" } : answer(item));
        const upgrade = await upgrading(made);

        await stops(made);

        await expect.poll(() => made.server.operations("volume.clone").length, EVENTUALLY).toBe(1);
        expect(await db().volumeSnapshot.count({ where: { kind: "PRE_UPGRADE", state: "READY" } })).toBe(1);
        expect((await upgradeRun(upgrade.id)).snapshotId).not.toBeNull();
    });

    it("ends an upgrade once the Agent reports its task ended", async () => {
        const made = await setup({ appType: "POSTGRES" });
        const { app, server, volume } = made;
        const upgrade = await upgrading(made);
        const task = await db().task.create({
            data: {
                id: "upgrade-task",
                appId: app.id,
                environmentId: app.environmentId,
                source: `postgres-upgrade-${upgrade.id}`,
                serverId: server.id,
                payload: {},
                timeoutSeconds: 60,
                state: "RUNNING",
            },
        });
        await db().databaseUpgrade.update({
            where: { id: upgrade.id },
            data: { phase: "UPGRADING", taskId: task.id },
        });
        const item = await db().agentWork.create({
            data: {
                serverId: server.id,
                kind: "task.run",
                source: task.id,
                payload: {},
                deadline: new Date(Date.now() + 60_000),
                state: "RUNNING",
            },
        });

        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "FAILED",
            output: null,
            error: "The command exited with code 1.",
            data: {
                address: null,
                exitCode: 1,
                oomKilled: false,
                timedOut: false,
                cancelled: false,
                fenced: false,
            },
        });

        await expect.poll(async () => (await upgradeRun(upgrade.id)).status, EVENTUALLY).toBe("FAILED");
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).handle).toBe(volume.handle);
    });

    /** The copies of a move each Server was sent, one per item. */
    const copies = (server: FakeServer) => [
        ...new Map(
            server
                .operations("volumes.copy")
                .map(({ id, payload }) => [id, volumesCopyZodModel.parse(payload).direction]),
        ).values(),
    ];

    /** Both ends of the move's stage under way report at the same moment, on different instances of the API. */
    const copied = (servers: FakeServer[], stage: string) =>
        Promise.all(
            servers.map((server) =>
                server.sendResult({
                    workId:
                        server
                            .operations("volumes.copy")
                            .find(({ payload }) => volumesCopyZodModel.parse(payload).stage === stage)?.id ?? "",
                    attempt: 1,
                    state: "SUCCEEDED",
                    output: null,
                    error: null,
                    data: COPIED,
                }),
            ),
        );

    it("copies a moving Volume while its App runs, and once more when the Agent reports it stopped", async () => {
        const made = await setup({ servers: 2 });
        const target = fake?.servers[1] as FakeServer;
        const move = await volumeMoveService.start(made.organizationId, made.volume.id, target.id);
        await expect.poll(() => [copies(made.server), copies(target)], EVENTUALLY).toEqual([["send"], ["receive"]]);
        await copied([made.server, target], "live");
        const moved = () => db().volumeMove.findUniqueOrThrow({ where: { id: move.id } });
        await expect.poll(async () => (await moved()).phase, EVENTUALLY).toBe("STOPPING");
        expect([copies(made.server), copies(target)]).toEqual([["send"], ["receive"]]);

        await stops(made);

        await expect
            .poll(() => [copies(made.server), copies(target)], EVENTUALLY)
            .toEqual([
                ["send", "send"],
                ["receive", "receive"],
            ]);
        await copied([made.server, target], "final");
        await expect.poll(moved, EVENTUALLY).toMatchObject({ phase: "MOVED", appsStartedAt: expect.any(Date) });
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([made.app.id], "VolumeMove", expect.any(Date));
    });

    it("sends both copies of a move that waited for room once its target deleted the image, saying why it waited", async () => {
        const made = await setup({ servers: 2 });
        const target = fake?.servers[1] as FakeServer;
        await serverStorageService.recordReport(target.id, report(5 * GIB, [KEPT]));
        await db().volumeDeletion.create({
            data: {
                handle: KEPT,
                serverId: target.id,
                sizeBytes: BigInt(3 * GIB),
                notBefore: new Date(Date.now() + 24 * 3_600_000),
            },
        });
        const answer = target.answer;
        target.answer = (item) => (item.kind === "volume.delete" ? { state: "RUNNING" } : answer(item));
        await volumeMoveService.start(made.organizationId, made.volume.id, target.id);
        const stateError = async () =>
            (await db().appVolume.findUniqueOrThrow({ where: { id: made.volume.id } })).stateError;

        await expect
            .poll(stateError, EVENTUALLY)
            .toBe("Server fake-server-2 is still deleting Volumes to make room for the Volume's copy.");
        expect([copies(made.server), copies(target)]).toEqual([[], []]);
        const deletions = () => target.operations("volume.delete").map(({ payload }) => payload);
        await expect.poll(deletions, EVENTUALLY).toContainEqual({ volume: KEPT });
        const [deletion] = target.operations("volume.delete");

        // The deletion's result arrives before the storage report that no longer lists the image.
        await target.sendResult({
            workId: deletion?.id ?? "",
            attempt: 1,
            state: "SUCCEEDED",
            output: null,
            error: null,
            data: null,
        });

        await expect.poll(() => [copies(made.server), copies(target)], EVENTUALLY).toEqual([["send"], ["receive"]]);
        expect(await stateError()).toBeNull();
    });

    it("starts the Apps of an ended restore as soon as their Server's Agent is back", async () => {
        const made = await setup();
        const { server, gatewayUrl, app } = made;
        const restore = await restoring(made);
        await db().agentSession.updateMany({ where: { serverId: server.id }, data: { closedAt: new Date() } });
        await volumeRestoreService.cancel(made.organizationId, restore.id);
        expect(await restoreRun(restore.id)).toMatchObject({ status: "CANCELLED", appsStartedAt: null });
        expect(mocks.redeploy).not.toHaveBeenCalled();

        await openTestSession(server.id, server.identity, gatewayUrl, AGENT_CAPABILITIES);

        await expect.poll(async () => (await restoreRun(restore.id)).appsStartedAt, EVENTUALLY).toBeInstanceOf(Date);
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeRestore", expect.any(Date));
    });

    /** The Agent ends an operation it was sent, as its journal says. */
    const ends = (server: FakeServer, workId: string | undefined, state: "SUCCEEDED" | "RESTARTING" = "SUCCEEDED") =>
        server.sendResult({ workId: workId ?? "", attempt: 1, state, output: null, error: null, data: null });

    it("takes each step of a Server's removal once the Agent reports the one before it done", async () => {
        const { organizationId, computeId } = await setup({ servers: 2 });
        const removed = fake?.servers[1] as FakeServer;
        removed.answer = () => ({ state: "RUNNING" });
        const { name } = await db().computeNode.findUniqueOrThrow({ where: { id: removed.id } });
        const modes = () => [
            ...new Map(
                removed.operations("cleanup").map(({ id, payload }) => [id, cleanupZodModel.parse(payload).mode]),
            ).values(),
        ];
        await computeDecommissionService.requestNode(organizationId, computeId, name, false);
        await computeDecommissionService.advanceDrains();

        await expect.poll(modes, EVENTUALLY).toEqual(["UNINSTALL"]);
        await ends(removed, removed.operations("cleanup")[0]?.id);

        await expect.poll(modes, EVENTUALLY).toEqual(["UNINSTALL", "FINALIZE"]);
        await ends(removed, removed.operations("cleanup").at(-1)?.id);
        expect(await db().computeNodeCleanupTask.findUniqueOrThrow({ where: { nodeId: removed.id } })).toMatchObject({
            status: "SUCCEEDED",
        });
    });

    it("cleans a Server soon after the last visitor DNS may send it, which no Agent reports", async () => {
        const { organizationId, computeId } = await setup({ servers: 2 });
        const removed = fake?.servers[1] as FakeServer;
        removed.answer = () => ({ state: "RUNNING" });
        const { name } = await db().computeNode.findUniqueOrThrow({ where: { id: removed.id } });
        const task = () => db().computeNodeCleanupTask.findUniqueOrThrow({ where: { nodeId: removed.id } });
        const leftDns = (minutesAgo: number) =>
            db().computeNode.update({
                where: { id: removed.id },
                data: { entranceAddress: null, entranceLeftAt: new Date(Date.now() - minutesAgo * 60_000) },
            });
        await computeDecommissionService.requestNode(organizationId, computeId, name, false);
        await leftDns(0);
        await computeDecommissionService.advanceDrains();
        // What the signal makes the worker do, waited for here.
        await agentWorkService.deliver(removed.id);
        expect(await task()).toMatchObject({ mode: "UNINSTALL", status: "PENDING" });
        expect(removed.operations("cleanup")).toEqual([]);

        await leftDns(60);
        await computeDecommissionService.deliverWaiting();

        await expect.poll(() => removed.operations("cleanup").length, EVENTUALLY).toBe(1);
    });

    it("checks a restarted Server, keeps its kernel and opens it again as its Agent reports each", async () => {
        const { server, computeId } = await setup();
        const kernel = "7.0.0-44-generic";
        const facts = protocolV1Fixture<object>("report.security.json");
        const booted = (bootId: string, running: string) => ({
            ...facts,
            collectedAt: new Date().toISOString(),
            bootId,
            kernel: { running, newestInstalled: kernel, installed: ["7.0.0-34-generic", kernel] },
        });
        expect((await server.securityReport(booted("boot-1", "7.0.0-34-generic"))).status).toBe(200);
        await db().computeNode.update({
            where: { id: server.id },
            data: { agentVersion: "0.64.0", lastSeenAt: new Date() },
        });
        const asked = ["reboot", "runtime.check", "security.operation"];
        server.answer = ({ kind }) => ({ state: asked.includes(kind) ? "RUNNING" : "SUCCEEDED" });
        await systemUpdateService.start(computeId, "RESTART", server.id, "owner@example.com");
        await systemUpdateService.advanceRuns();
        await expect.poll(() => server.operations("reboot").length, EVENTUALLY).toBe(1);
        const rebootId = server.operations("reboot")[0]?.id;
        await ends(server, rebootId, "RESTARTING");
        const state = async () =>
            (await db().systemUpdateStep.findFirstOrThrow({ where: { nodeId: server.id } })).state;
        expect(await state()).toBe("RESTARTING");

        // The Agent that starts after the boot says how the restart went, then how the Server is.
        await ends(server, rebootId);
        expect((await server.securityReport(booted("boot-2", kernel))).status).toBe(200);
        await expect.poll(state, EVENTUALLY).toBe("CHECKING");
        expect(server.operations("runtime.check")).toEqual([]);
        expect((await server.report(server.journal.heartbeat())).status).toBe(200);

        await expect.poll(() => server.operations("runtime.check").length, EVENTUALLY).toBe(1);
        await ends(server, server.operations("runtime.check")[0]?.id);

        await expect
            .poll(() => server.operations("security.operation").map(({ payload }) => payload), EVENTUALLY)
            .toEqual([{ action: "SET_BOOT_KERNEL", kernel }]);
        await ends(server, server.operations("security.operation")[0]?.id);

        await db().replica.updateMany({ data: { desiredState: "STOP" } });
        await expect
            .poll(async () => {
                await server.report(server.journal.heartbeat());
                return (await db().systemUpdateRun.findFirstOrThrow({ where: { computeId } })).state;
            }, EVENTUALLY)
            .toBe("COMPLETED");
    });

    it("saves a Volume once when the Agent's report and the worker's job handle its stop at the same moment", async () => {
        const made = await setup();
        const restore = await restoring(made);
        const upgrade = await upgrading(made);
        // The passes below find the containers stopped at the same moment as the report arrives.
        await db().replica.updateMany({ data: { phase: "STOPPED" } });

        await Promise.all([
            stops(made),
            volumeRestoreService.reconcileOpen(),
            elsewhere(volumeRestoreService).reconcileOpen(),
            databaseUpgradeService.reconcileOpen(),
            elsewhere(databaseUpgradeService).reconcileOpen(),
        ]);

        await expect.poll(async () => (await restoreRun(restore.id)).appsStartedAt, EVENTUALLY).toBeInstanceOf(Date);
        await expect.poll(async () => (await upgradeRun(upgrade.id)).phase, EVENTUALLY).not.toBe("SAVING");
        const saved = await db().volumeSnapshot.findMany({
            where: { kind: { in: ["PRE_RESTORE", "PRE_UPGRADE"] } },
            orderBy: { kind: "asc" },
        });
        expect(saved.map(({ kind }) => kind)).toEqual(["PRE_RESTORE", "PRE_UPGRADE"]);
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([made.app.id], "VolumeRestore", expect.any(Date));
    });
});

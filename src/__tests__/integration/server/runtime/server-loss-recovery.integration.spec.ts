const mocks = vi.hoisted(() => ({ redeploy: vi.fn() }));
// Starting the Apps on their new Server deploys them, which these specs only count.
vi.mock("@/server/deployments/redeploy-as-last-ran.utils", () => ({ redeployAsLastRan: mocks.redeploy }));

import { performance } from "node:perf_hooks";
import type { Task } from "@prisma/client";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import runtimeAlertsService from "@/server/alerts/runtime-alerts.service";
import backupStorageService from "@/server/backups/backup-storage.service";
import databaseRestoreService from "@/server/backups/database-restore.service";
import postgresPhysicalRestoreService from "@/server/backups/postgres-physical-restore.service";
import postgresWalStreamService, { WAL_STREAM_HANDOVER_MS } from "@/server/backups/postgres-wal-stream.service";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import netConfigService from "@/server/runtime/net-config.service";
import { appRuntimeSpec } from "@/server/runtime/runtime-spec.utils";
import sealedArtifactService from "@/server/runtime/sealed-artifact.service";
import { MOVE_WAIT_MS } from "@/server/runtime/server-loss.utils";
import taskService from "@/server/runtime/task.service";
import volumeService from "@/server/runtime/volume.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import volumeRelocationService from "@/server/runtime/volume-relocation.service";
import { RETURNED_KEPT_MS } from "@/server/runtime/volume-relocation.utils";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const SHA = "c".repeat(64);
const LOST = { noSession: true, noHandshake: true, outsideProbeFails: true };
const RUNNER_IMAGE = `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`;

/** A storage report of a volume filesystem this large, listing these images. */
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
        volumes: images.map((id) => ({ id, sizeBytes: GIB, allocatedBytes: 0, snapshots: 0, mounted: false })),
        orphans: [],
        returned: [],
    };
}

/**
 * Databases and volume Apps after a Server loss against PostgreSQL and a FakeAgent of two Servers: nothing but a
 * Continuous PostgreSQL relocates by itself, and only under the lease rule and with a recent archive; "Restore on
 * another Server" is offered once the three signals declared the loss, restores every Volume of the group into new
 * images on the target and swaps them in one transaction; the old copies stay apart, answered "moved", and go to
 * returned/ once their Server is back, never mounted, then away after 7 days. A restore that fails before its swap gives
 * them back.
 */
describe("A Server loss", () => {
    const ctx = createPrismaTestContext("server-loss-recovery");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;
    let tasks = 0;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "server-loss-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "server-loss-integration-gateway-key-01");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", RUNNER_IMAGE);
        mocks.redeploy.mockResolvedValue(undefined);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "info").mockImplementation(() => undefined);
        // The runner's task is recorded where placement put it; its end is written below as the Agent reports it.
        vi.spyOn(taskService, "startOwn").mockImplementation(async (input) => {
            const placement = input.placement as { serverId: string };
            const app = await db().app.findUniqueOrThrow({ where: { id: input.appId ?? "" } });
            tasks += 1;
            return db().task.create({
                data: {
                    id: `task-${tasks}`,
                    appId: app.id,
                    environmentId: app.environmentId,
                    source: input.source,
                    serverId: placement.serverId,
                    payload: {},
                    timeoutSeconds: input.timeoutSeconds,
                    state: "RUNNING",
                },
            });
        });
        vi.spyOn(backupStorageService, "runCredentials").mockResolvedValue({
            endpoint: "https://s3.example.test",
            region: "eu",
            bucket: "backups",
            accessKey: "key",
            secretKey: "secret",
            usePathStyle: true,
            skipTlsVerify: false,
        });
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        mocks.redeploy.mockReset();
    });

    /** Two connected Apps Servers with room, and an App of `appType` whose Volume is made on the first. */
    async function setup(appType = "APP", mountPath = "/data") {
        fake = await startFakeAgent({ servers: 2 });
        const [source, target] = fake.servers;
        if (!source || !target) throw new Error("two Servers");
        for (const [index, server] of [source, target].entries()) {
            await db().computeNode.update({
                where: { id: server.id },
                data: { roles: ["general", "database"], meshAddress: `10.192.38.${index + 4}/24`, schedulable: true },
            });
            await serverStorageService.recordReport(server.id, report(100 * GIB));
        }
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "server-loss",
            organizationId,
            fake.computeId,
        );
        const app = await db().app.create({
            data: { name: "shop", appType, projectId: project.id, environmentId: environment.id },
        });
        const volume = await db().appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: mountPath,
                size: 1024,
                imageSize: 1024,
                serverId: source.id,
                state: "READY",
            },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId,
                name: "Bucket",
                bucketName: "backups",
                endpoint: "https://s3.example.test",
                region: "eu",
                encryptedAccessKeyId: "key",
                encryptedSecretKey: "secret",
            },
        });
        return { source, target, organizationId, app, volume, storageId: storage.id, computeId: fake.computeId };
    }

    type Setup = Awaited<ReturnType<typeof setup>>;

    /** A completed Backup of the schedule, its data from `at`. */
    async function backup(
        {
            organizationId,
            computeId,
            app,
            volume,
            storageId,
        }: Pick<Setup, "organizationId" | "computeId" | "app" | "volume" | "storageId">,
        kind: "VOLUME" | "DATABASE_LOGICAL" | "POSTGRES_PHYSICAL",
        at: Date,
    ) {
        const policy =
            (await db().backupPolicy.findFirst({ where: { appId: app.id, kind } })) ??
            (await db().backupPolicy.create({
                data: {
                    organizationId,
                    computeId,
                    appId: app.id,
                    volumeId: kind === "VOLUME" ? volume.id : null,
                    storageConnectionId: storageId,
                    name: kind,
                    kind,
                    schedule: "30 3 * * *",
                    encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
                },
            }));
        const run = await db().backupRun.create({
            data: { organizationId, computeId, policyId: policy.id, status: "COMPLETED", startedAt: at },
        });
        const artifact = await db().backupArtifact.create({
            data: {
                runId: run.id,
                kind: kind === "POSTGRES_PHYSICAL" ? "POSTGRES_PHYSICAL_FULL" : kind,
                objectKey: `organizations/${organizationId}/backup-policies/${policy.id}/runs/${run.id}/artifact.data`,
                completedAt: new Date(at.getTime() + 60_000),
                ...(kind === "POSTGRES_PHYSICAL" && {
                    walGeneration: 1,
                    timelineId: "1",
                    walEnd: "0/3000120",
                    codec: "ZSTD",
                }),
            },
        });
        return { policy, artifact };
    }

    /** The Server is lost; `confirmed` when all three signals said so. */
    async function lose(server: FakeServer, confirmed: boolean, t0 = new Date(Date.now() - 20 * 60_000)) {
        await db().serverLease.upsert({
            where: { serverId: server.id },
            create: { serverId: server.id, renewedAt: t0, watchingSince: t0, contacts: [], epochs: [] },
            update: { renewedAt: t0 },
        });
        await db().computeNode.update({
            where: { id: server.id },
            data: { lostAt: new Date(t0.getTime() + 45_000), lossConfirmedAt: confirmed ? new Date() : null },
        });
        await db().agentSession.updateMany({ where: { serverId: server.id }, data: { closedAt: new Date() } });
        return t0;
    }

    const connectAgain = (server: FakeServer) =>
        db().agentSession.updateMany({ where: { serverId: server.id }, data: { closedAt: null } });

    /** The Server is connected again and applied its workloads document. */
    async function comeBack(server: FakeServer) {
        await connectAgain(server);
        await db().computeNode.update({ where: { id: server.id }, data: { lostAt: null, lossConfirmedAt: null } });
    }

    /** The next operation of `kind` the Server takes that it did not take before. */
    async function next(server: FakeServer, kind: AgentWorkItem["kind"], seen: Set<string>) {
        for (let round = 0; round < 50; round++) {
            await agentWorkService.deliver(server.id);
            const item = server.operations(kind).find(({ id }) => !seen.has(id));
            if (item) {
                seen.add(item.id);
                return item;
            }
            await new Promise((resolve) => setImmediate(resolve));
        }
        throw new Error(`The Server received no ${kind} item.`);
    }

    async function succeed(server: FakeServer, item: { id: string }, data: unknown = null) {
        const answer = await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "SUCCEEDED",
            output: null,
            error: null,
            data: data as never,
        });
        expect(answer.status).toBe(200);
    }

    /** The runner's task wrote and checked the Backup into the new image, as its result line says. */
    async function runnerEnded(restoreId: string, result: Record<string, unknown>) {
        const restore = await db().restoreRun.findUniqueOrThrow({ where: { id: restoreId } });
        const task = (await db().task.findUniqueOrThrow({ where: { id: restore.taskId ?? "" } })) as Task;
        const line = {
            version: 1,
            status: "COMPLETED",
            runId: restore.id,
            artifactId: restore.artifactId,
            durationMs: 1200,
            completedAt: new Date().toISOString(),
            ...result,
        };
        await db().task.update({
            where: { id: task.id },
            data: { state: "SUCCEEDED", exitCode: 0, finishedAt: new Date(), output: `${JSON.stringify(line)}\n` },
        });
        await volumeRestoreService.reconcile(restore.id);
    }

    /** The workloads the lost Server's peers answer it "moved" for. */
    async function moved(computeId: string) {
        const { document } = await netConfigService.desiredFor(computeId);
        return document.moved;
    }

    it("offers Restore on another Server only once all three signals declared the Server lost", async () => {
        const setupState = await setup();
        const { organizationId, app, source, target } = setupState;
        const backupAt = new Date(Date.now() - 3 * 3_600_000);
        await backup(setupState, "VOLUME", backupAt);

        expect(await volumeRelocationService.optionsFor(organizationId, app.id)).toMatchObject({
            lostServer: null,
            refusal: expect.stringContaining("is connected"),
        });
        await expect(volumeRelocationService.restore(organizationId, app.id, {})).rejects.toThrow("is connected");

        const t0 = await lose(source, false);
        expect((await volumeRelocationService.optionsFor(organizationId, app.id)).refusal).toContain(
            "has not confirmed it is gone yet",
        );

        await lose(source, true, t0);
        // A volume App never moves by itself, whatever the verdict.
        const observingSince = new Date(t0.getTime() - 3_600_000);
        const lost = {
            id: source.id,
            name: "fake-server-1",
            lostAt: t0,
            signals: LOST,
            disturbed: false,
            observingSince,
        };
        await volumeRelocationService.relocateLost([lost]);
        expect(await db().serverLossRecovery.count()).toBe(0);
        const options = await volumeRelocationService.optionsFor(organizationId, app.id);
        expect(options).toMatchObject({
            lostServer: { id: source.id, lostAt: t0 },
            refusal: null,
            volumes: [{ containerMountPath: "/data", source: "VOLUME_BACKUP", backupAt }],
            dataUpTo: backupAt,
            targets: [{ id: target.id, refusal: null }],
        });
        expect(options.window).toMatch(
            /Writes made after .+ are not in them\. .+ was lost at .+; if it is only unreachable, it may still be taking writes, which are kept apart on it and never merged\./,
        );
    });

    it("restores a volume App on another Server, keeps the old copy apart, and returns it once its Server is back", async () => {
        const setupState = await setup();
        const { organizationId, app, volume, source, target, computeId } = setupState;
        const { artifact } = await backup(setupState, "VOLUME", new Date(Date.now() - 3_600_000));
        await lose(source, true);
        const seen = new Set<string>();

        const { id: recoveryId } = await volumeRelocationService.restore(organizationId, app.id, {
            targetServerId: target.id,
        });

        const restore = await db().restoreRun.findFirstOrThrow({ where: { recoveryId } });
        expect(restore).toMatchObject({ targetServerId: target.id, artifactId: artifact.id, volumePhase: "CREATING" });
        // Confirming quarantines the old copy at once: the lost Server's peers answer it "moved".
        expect(await db().returnedVolume.findUniqueOrThrow({ where: { handle: volume.handle } })).toMatchObject({
            serverId: source.id,
            returnedAt: null,
        });
        expect(await moved(computeId)).toContainEqual({
            workload: `volume:${volume.handle}`,
            from: source.id,
            epoch: 1,
        });
        // The App is held while it is restored: a second restore is refused.
        await expect(volumeRelocationService.restore(organizationId, app.id, {})).rejects.toThrow();

        // The new image is made on the target, and the runner's task writes the Backup into it there.
        const created = await next(target, "volume.create", seen);
        expect(created.payload).toMatchObject({ volume: restore.replacementHandle });
        await succeed(target, created, { sizeBytes: GIB });
        await volumeRestoreService.reconcile(restore.id);
        const task = await db().task.findFirstOrThrow({ where: { source: { contains: restore.id } } });
        expect(task.serverId).toBe(target.id);
        // Nothing changed before the swap.
        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            handle: volume.handle,
            serverId: source.id,
        });

        await runnerEnded(restore.id, { action: "RESTORE", restoreVerified: true });
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } })).toMatchObject({
            volumePhase: "RESTORED",
            preRestoreSnapshotId: null,
        });
        await volumeRelocationService.reconcileOpen();

        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            handle: restore.replacementHandle,
            serverId: target.id,
            state: "READY",
        });
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } })).toMatchObject({
            status: "COMPLETED",
            volumePhase: "SWAPPED",
            activeTargetKey: null,
        });
        expect(await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recoveryId } })).toMatchObject({
            phase: "DEPLOYING",
        });
        expect(mocks.redeploy).toHaveBeenCalledWith([app.id], "ServerLoss");
        // The old copy is no Volume's and no deletion's: it never mounts, and it is not deleted or sent to orphan/.
        expect(await db().volumeDeletion.count({ where: { handle: volume.handle } })).toBe(0);
        expect((await volumeService.mountableOn(source.id)).has(volume.handle)).toBe(false);
        await serverStorageService.recordReport(source.id, report(100 * GIB, [volume.handle]));
        expect((await volumeService.workFor(source.id)).map(({ kind }) => kind)).not.toContain("volume.quarantine");
        // Nothing is returned while the Server is away.
        expect(await volumeRelocationService.workFor(source.id)).toEqual([]);

        await comeBack(source);
        const returning = await next(source, "volume.return", seen);
        expect(returning.payload).toEqual({ volume: volume.handle });
        await succeed(source, returning, { found: true, sizeBytes: GIB, sha256: SHA });

        const returned = await db().returnedVolume.findUniqueOrThrow({ where: { handle: volume.handle } });
        expect(returned).toMatchObject({ sha256: SHA, sizeBytes: BigInt(GIB) });
        expect(returned.expiresAt?.getTime()).toBe((returned.returnedAt?.getTime() ?? 0) + RETURNED_KEPT_MS);
        expect(await moved(computeId)).not.toContainEqual(
            expect.objectContaining({ workload: `volume:${volume.handle}` }),
        );
        expect(await volumeRelocationService.returnedOf(app.id)).toMatchObject([
            { handle: volume.handle, mountPath: "/data", serverName: expect.any(String), sha256: SHA },
        ]);

        // After its 7 days the copy is deleted from its Server.
        await db().returnedVolume.update({ where: { handle: volume.handle }, data: { expiresAt: new Date(0) } });
        const deleted = await next(source, "volume.delete", seen);
        expect(deleted.payload).toEqual({ volume: volume.handle });
        await succeed(source, deleted);
        expect(await db().returnedVolume.count()).toBe(0);
    });

    it("ends a restore whose Volume failed before its swap, gives the App its data back and offers it again", async () => {
        const setupState = await setup();
        const { organizationId, app, volume, source, target, computeId } = setupState;
        await backup(setupState, "VOLUME", new Date(Date.now() - 3_600_000));
        await lose(source, true);
        const seen = new Set<string>();
        const { id: recoveryId } = await volumeRelocationService.restore(organizationId, app.id, {});
        const restore = await db().restoreRun.findFirstOrThrow({ where: { recoveryId } });

        const created = await next(target, "volume.create", seen);
        await target.sendResult({
            workId: created.id,
            attempt: 1,
            state: "FAILED",
            output: null,
            error: "no space left",
            data: null,
        });
        await volumeRelocationService.reconcileOpen();

        expect(await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recoveryId } })).toMatchObject({
            phase: "FAILED",
            error: expect.stringContaining("no space left"),
        });
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } })).toMatchObject({
            status: "FAILED",
            activeTargetKey: null,
        });
        // The Volume is as it was, its new image goes, and nothing is kept apart.
        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            handle: volume.handle,
            serverId: source.id,
        });
        expect(await db().volumeDeletion.count({ where: { handle: restore.replacementHandle ?? "" } })).toBe(1);
        expect(await db().returnedVolume.count()).toBe(0);
        expect(await moved(computeId)).toEqual([]);
        expect(await volumeRelocationService.optionsFor(organizationId, app.id)).toMatchObject({
            lostServer: { id: source.id },
            refusal: null,
            targets: [{ id: target.id }],
        });
        // Back on its Server it runs from that data, and nothing offers to restore it elsewhere.
        await comeBack(source);
        expect(await volumeRelocationService.workFor(source.id)).toEqual([]);
        const { ownership } = await workloadDesiredService.desiredFor(source.id);
        expect(ownership).toEqual([{ workload: `volume:${volume.handle}`, epoch: 2 }]);
        expect((await volumeRelocationService.optionsFor(organizationId, app.id)).lostServer).toBeNull();
        await expect(volumeRelocationService.restore(organizationId, app.id, {})).rejects.toThrow("is connected");
    });

    it("loses nothing when the Server returns before anyone restored", async () => {
        const setupState = await setup();
        const { organizationId, app, volume, source, computeId } = setupState;
        await backup(setupState, "VOLUME", new Date(Date.now() - 3_600_000));
        await lose(source, true);
        await comeBack(source);

        expect(await volumeRelocationService.optionsFor(organizationId, app.id)).toMatchObject({ lostServer: null });
        expect(await db().returnedVolume.count()).toBe(0);
        expect(await moved(computeId)).toEqual([]);
        expect((await volumeService.mountableOn(source.id)).has(volume.handle)).toBe(true);
    });

    it("starts a database empty and restores its logical Backup once it runs, when that Backup is the newest", async () => {
        const setupState = await setup("MYSQL", "/var/lib/mysql");
        const { organizationId, app, volume, source, target } = setupState;
        await backup(setupState, "VOLUME", new Date(Date.now() - 5 * 3_600_000));
        const { artifact: logical } = await backup(setupState, "DATABASE_LOGICAL", new Date(Date.now() - 3_600_000));
        await lose(source, true);
        const seen = new Set<string>();
        const start = vi.spyOn(databaseRestoreService, "start").mockImplementation(async (orgId, artifactId, appId) =>
            db().restoreRun.create({
                data: {
                    organizationId: orgId,
                    computeId: setupState.computeId,
                    artifactId,
                    targetAppId: appId,
                    targetEnvironmentId: app.environmentId,
                    status: "PREPARING",
                },
            }),
        );

        const options = await volumeRelocationService.optionsFor(organizationId, app.id);
        expect(options.volumes).toMatchObject([{ source: "DATABASE_BACKUP" }]);
        const { id: recoveryId } = await volumeRelocationService.restore(organizationId, app.id, {});
        const restore = await db().restoreRun.findFirstOrThrow({ where: { recoveryId } });
        expect(restore.artifactId).toBeNull();

        // An empty Volume needs only its new image.
        await succeed(target, await next(target, "volume.create", seen), { sizeBytes: GIB });
        expect((await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } })).volumePhase).toBe("RESTORED");
        await volumeRelocationService.reconcileOpen();
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).serverId).toBe(target.id);
        await volumeRelocationService.reconcileOpen();

        expect(start).toHaveBeenCalledWith(organizationId, logical.id, app.id);
        const recovery = await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recoveryId } });
        expect(recovery).toMatchObject({ phase: "DATABASE", databaseArtifactId: logical.id });
        await db().restoreRun.update({
            where: { id: recovery.databaseRestoreId ?? "" },
            data: { status: "COMPLETED" },
        });
        await volumeRelocationService.reconcileOpen();
        expect(await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recoveryId } })).toMatchObject({
            phase: "COMPLETED",
        });
    });

    it("starts a nearly full database empty in a larger Volume, with room for what its dump writes", async () => {
        const setupState = await setup("POSTGRES", "/var/lib/postgresql");
        const { organizationId, app, volume, source, target } = setupState;
        const full = report(100 * GIB, [volume.handle]);
        for (const image of full.volumes) image.allocatedBytes = 0.85 * GIB;
        await serverStorageService.recordReport(source.id, full);
        const { artifact } = await backup(setupState, "DATABASE_LOGICAL", new Date(Date.now() - 3_600_000));
        await db().backupArtifact.update({ where: { id: artifact.id }, data: { rawSizeBytes: BigInt(GIB / 8) } });
        await lose(source, true);

        // A Server with room for the Volume alone cannot take it.
        await serverStorageService.recordReport(target.id, report(1.5 * GIB));
        const tight = await volumeRelocationService.optionsFor(organizationId, app.id);
        expect(tight.targets).toMatchObject([
            { refusal: expect.stringMatching(/has room for 1\.5 GB more of Volumes, and this move needs 1\.8\d? GB/) },
        ]);
        expect(tight.volumes).toMatchObject([
            { enlarged: expect.stringMatching(/takes 1\.8\d? GB instead of 1 GB: its restore needs the room/) },
        ]);

        await serverStorageService.recordReport(target.id, report(100 * GIB));
        await volumeRelocationService.restore(organizationId, app.id, {});
        const created = await next(target, "volume.create", new Set());
        const { sizeBytes } = created.payload as { sizeBytes: number };
        expect(sizeBytes).toBeGreaterThan(1.8 * GIB);
        expect(sizeBytes).toBeLessThan(2 * GIB);
    });

    describe("a Continuous PostgreSQL database", () => {
        /**
         * A database owned by its Server, which went quiet at T0, with a member that heard nothing from it since. Its
         * stream last confirmed its archive, and the database last committed, this long before T0.
         */
        async function lostDatabase(confirmedLagMs: number, commitLagMs = confirmedLagMs) {
            const setupState = await setup("POSTGRES", "/var/lib/fp-postgres");
            const { app, source, target } = setupState;
            const { policy, artifact } = await backup(
                setupState,
                "POSTGRES_PHYSICAL",
                new Date(Date.now() - 3_600_000),
            );
            await volumeRelocationService.reconcileOwnership();
            expect(
                await db().workloadOwnership.findUniqueOrThrow({ where: { workload: `postgres:${app.id}` } }),
            ).toMatchObject({
                serverId: source.id,
                epoch: 1,
            });
            for (const server of [source, target]) {
                await agentWorkService.deliver(server.id);
                await server.report(server.journal.snapshot());
                await server.report(server.journal.heartbeat());
            }
            const clock = async () =>
                (await db().$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`)[0]?.now ?? new Date(0);
            const t0 = new Date((await clock()).getTime() - MOVE_WAIT_MS.postgres - 20_000);
            await lose(source, true, t0);
            await db().computeNode.update({ where: { id: source.id }, data: { netTakeover: [target.id] } });
            await target.report(
                target.journal.heartbeat({
                    watchingMs: 3_600_000,
                    contacts: [{ server: source.id, ageMs: MOVE_WAIT_MS.postgres + 60_000 }],
                    epochs: [],
                    generation: 0,
                }),
            );
            vi.spyOn(backupStorageService, "walBytesAfter").mockResolvedValue(0);
            vi.spyOn(backupStorageService, "archiveEnd").mockResolvedValue({
                at: new Date(t0.getTime() - commitLagMs),
                confirmedAt: new Date(t0.getTime() - confirmedLagMs),
            });
            vi.spyOn(postgresPhysicalRestoreService, "plan").mockResolvedValue({
                volumeId: setupState.volume.id,
                environmentId: app.environmentId,
                recoveryMode: "LATEST",
                recoveryTargetTime: undefined,
            });
            vi.spyOn(postgresPhysicalRestoreService, "taskSpec").mockResolvedValue({} as never);
            const lost = {
                id: source.id,
                name: "fake-server-1",
                lostAt: t0,
                signals: LOST,
                disturbed: false,
                observingSince: new Date((await clock()).getTime() - 3_600_000),
            };
            return { ...setupState, policy, artifact, t0, lost };
        }

        it("relocates to the end of its archive only under the lease rule, with a new WAL generation and its last commit", async () => {
            // Its archive holds WAL received after T0.
            const { app, volume, source, target, policy, artifact, lost } = await lostDatabase(-30_000);
            const seen = new Set<string>();

            // The lease rule's wait has not passed on the worker's own clock: it stays.
            const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
            await volumeRelocationService.relocateLost([lost]);
            expect(await db().serverLossRecovery.count()).toBe(0);

            monotonic.mockReturnValue(MOVE_WAIT_MS.postgres);
            await volumeRelocationService.relocateLost([lost]);
            const recovery = await db().serverLossRecovery.findFirstOrThrow({ include: { restores: true } });
            expect(recovery).toMatchObject({ kind: "AUTOMATIC", targetServerId: target.id, phase: "RESTORING" });
            expect(recovery.restores).toMatchObject([{ artifactId: artifact.id, recoveryMode: "LATEST" }]);
            // Tried once per loss.
            await volumeRelocationService.relocateLost([lost]);
            expect(await db().serverLossRecovery.count()).toBe(1);

            const [restore] = recovery.restores;
            await succeed(target, await next(target, "volume.create", seen), { sizeBytes: GIB });
            await volumeRestoreService.reconcile(restore?.id ?? "");
            const lastCommit = new Date(lost.lostAt.getTime() + 25_000);
            const confirmed = new Date(lost.lostAt.getTime() + 30_000);
            await runnerEnded(restore?.id ?? "", {
                action: "PHYSICAL_RESTORE",
                recoveredLsn: "0/3000060",
                recoveredAt: lastCommit.toISOString(),
                completeUntil: confirmed.toISOString(),
            });
            await volumeRelocationService.reconcileOpen();

            expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
                serverId: target.id,
                handle: restore?.replacementHandle,
            });
            expect(await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recovery.id } })).toMatchObject({
                phase: "DEPLOYING",
                lastCommitAt: lastCommit,
                completeUntil: confirmed,
            });
            // A new timeline archives under a new WAL prefix.
            expect((await db().backupPolicy.findUniqueOrThrow({ where: { id: policy.id } })).walGeneration).toBe(2);
            // Its ownership moved to the target at a raised epoch, moved from the lost Server, whose peers tell it.
            expect(
                await db().workloadOwnership.findUniqueOrThrow({ where: { workload: `postgres:${app.id}` } }),
            ).toMatchObject({ serverId: target.id, movedFrom: source.id, epoch: 2 });
            const event = await db().appEvent.findFirstOrThrow({
                where: { appId: app.id, reason: "RESTORED_ELSEWHERE" },
            });
            expect(event.message).toContain("Data up to");
            expect(event.message).toContain("its Backups could not restore the writes after it");
            expect(event.message).toContain("Its last commit was made at");
        });

        async function streamsOf(policyId: string) {
            return db().replica.findMany({
                where: { backupPolicyId: policyId },
                select: { id: true, serverId: true, desiredState: true },
                orderBy: { createdAt: "asc" },
            });
        }

        /** The WAL streams the Server's workloads document holds, by their state. */
        async function streamStates(serverId: string) {
            const plan = await workloadDesiredService.desiredFor(serverId);
            return plan
                .document()
                .replicas.filter(({ walStream }) => walStream)
                .map(({ state }) => state);
        }

        it("keeps one WAL stream, beside the database on its new Server, once the lost Server is back", async () => {
            const { app, volume, source, target, policy, lost } = await lostDatabase(-30_000);
            await db().app.update({
                where: { id: app.id },
                data: {
                    containerImageSource: "postgres:18",
                    encryptedVariables: EnvVarUtils.encrypt({
                        POSTGRES_DB: "app",
                        POSTGRES_USER: "app",
                        POSTGRES_PASSWORD: "app-password",
                    }),
                    appPorts: { create: [{ port: 5432 }] },
                },
            });
            await db().backupPolicy.update({
                where: { id: policy.id },
                data: { environmentId: app.environmentId, databaseEngine: "POSTGRESQL", databaseVersion: "18" },
            });
            // Before the loss the database and its stream ran on the lost Server.
            await db().replica.create({
                data: {
                    id: "r-db-old",
                    appId: app.id,
                    environmentId: app.environmentId,
                    serverId: source.id,
                    ready: true,
                    createdAt: new Date(Date.now() - 3_600_000),
                },
            });
            await postgresWalStreamService.reconcile(policy.id);
            const [old] = await db().replica.findMany({ where: { backupPolicyId: policy.id } });
            expect(old).toMatchObject({ serverId: source.id, desiredState: "RUN" });

            const seen = new Set<string>();
            const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
            await volumeRelocationService.relocateLost([lost]);
            monotonic.mockReturnValue(MOVE_WAIT_MS.postgres);
            await volumeRelocationService.relocateLost([lost]);
            const recovery = await db().serverLossRecovery.findFirstOrThrow({ include: { restores: true } });
            const [restore] = recovery.restores;
            await succeed(target, await next(target, "volume.create", seen), { sizeBytes: GIB });
            await volumeRestoreService.reconcile(restore?.id ?? "");
            await runnerEnded(restore?.id ?? "", { action: "PHYSICAL_RESTORE", recoveredLsn: "0/3000060" });
            await volumeRelocationService.reconcileOpen();
            expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
                serverId: target.id,
            });

            // Its old stream streams no more as soon as the data is swapped, though the database has not started
            // on its new Server yet: it only uploads what it holds.
            await postgresWalStreamService.tidy();
            expect(await streamsOf(policy.id)).toEqual([{ serverId: source.id, desiredState: "DRAIN", id: old?.id }]);

            // The lost Server comes back before the database runs on its new one: nothing streams there.
            await comeBack(source);
            await volumeRelocationService.reconcileOwnership();
            await postgresWalStreamService.tidy();
            expect((await streamsOf(policy.id)).filter(({ desiredState }) => desiredState === "RUN")).toEqual([]);
            expect(await streamStates(source.id)).toEqual(["DRAIN"]);

            // The database runs on its new Server: one stream of the new generation starts beside it.
            await db().replica.create({
                data: {
                    id: "r-db-new",
                    appId: app.id,
                    environmentId: app.environmentId,
                    serverId: target.id,
                    ready: true,
                },
            });
            await postgresWalStreamService.tidy();
            await postgresWalStreamService.tidy();
            const running = (await streamsOf(policy.id)).filter(({ desiredState }) => desiredState === "RUN");
            expect(running).toEqual([{ serverId: target.id, desiredState: "RUN", id: expect.any(String) }]);
            expect(running[0]?.id).not.toBe(old?.id);
            expect((await db().backupPolicy.findUniqueOrThrow({ where: { id: policy.id } })).walGeneration).toBe(2);
            expect(await streamStates(target.id)).toEqual(["RUN"]);

            // Once its handover passed, the old one is gone from the returned Server.
            await postgresWalStreamService.tidy(new Date(Date.now() + WAL_STREAM_HANDOVER_MS));
            expect(await streamsOf(policy.id)).toEqual(running);
            expect(await streamStates(source.id)).toEqual([]);
        });

        it("relocates by itself after an hour without commits, as its stream confirmed the archive until the loss", async () => {
            const { organizationId, app, target, t0, lost } = await lostDatabase(40_000, 45 * 60_000);
            const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
            await volumeRelocationService.relocateLost([lost]);
            monotonic.mockReturnValue(MOVE_WAIT_MS.postgres);

            expect((await volumeRelocationService.relocateLost([lost])).size).toBe(0);

            expect(await db().serverLossRecovery.findFirstOrThrow()).toMatchObject({
                kind: "AUTOMATIC",
                phase: "RESTORING",
                targetServerId: target.id,
                dataUpTo: new Date(t0.getTime() - 40_000),
            });
            // The idle time is stated as what it is: no writes, not missing ones.
            expect(await volumeRelocationService.optionsFor(organizationId, app.id)).toMatchObject({
                dataUpTo: new Date(t0.getTime() - 40_000),
                lastCommitAt: new Date(t0.getTime() - 45 * 60_000),
            });
        });

        it("does not relocate when its stream stopped confirming the archive, however recent its commits, and says why", async () => {
            const { app, policy, lost } = await lostDatabase(6 * 60_000, 1_000);
            const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
            await volumeRelocationService.relocateLost([lost]);
            monotonic.mockReturnValue(MOVE_WAIT_MS.postgres);

            await volumeRelocationService.relocateLost([lost]);

            const recovery = await db().serverLossRecovery.findFirstOrThrow({ include: { restores: true } });
            expect(recovery).toMatchObject({ kind: "AUTOMATIC", phase: "FAILED", restores: [] });
            expect(recovery.error).toContain("were last confirmed to hold every write at");
            expect(recovery.error).toContain("more than 5 minutes before");
            expect(recovery.dataUpTo).toEqual(new Date(lost.lostAt.getTime() - 1_000));
            expect(await db().restoreRun.count()).toBe(0);
            expect(await db().returnedVolume.count()).toBe(0);
            expect(await db().appEvent.count({ where: { appId: app.id, reason: "RESTORE_ELSEWHERE_FAILED" } })).toBe(1);
            // Restore on another Server stays offered, with the time its data reaches.
            const options = await volumeRelocationService.optionsFor(recovery.organizationId, app.id);
            expect(options).toMatchObject({ refusal: null, dataUpTo: recovery.dataUpTo });
            expect(options.recovery?.error).toBe(recovery.error);
            // The archive was asked how far it restores from the newest Backup.
            expect(backupStorageService.archiveEnd).toHaveBeenLastCalledWith(
                expect.objectContaining({ id: policy.id }),
                "recovery-key",
                1,
                { timelineId: "1", walEnd: "0/3000120" },
            );
        });

        it("relocates to its newest Backup when nothing confirmed the archive since and the loss came soon after it", async () => {
            const { artifact, target, t0, lost } = await lostDatabase(0);
            vi.mocked(backupStorageService.archiveEnd).mockResolvedValue({});
            await db().backupArtifact.update({
                where: { id: artifact.id },
                data: {
                    completedAt: new Date(t0.getTime() - 2 * 60_000),
                    run: { update: { startedAt: new Date(t0.getTime() - 3 * 60_000) } },
                },
            });
            const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
            await volumeRelocationService.relocateLost([lost]);
            monotonic.mockReturnValue(MOVE_WAIT_MS.postgres);

            await volumeRelocationService.relocateLost([lost]);

            expect(await db().serverLossRecovery.findFirstOrThrow()).toMatchObject({
                kind: "AUTOMATIC",
                targetServerId: target.id,
                phase: "RESTORING",
            });
        });

        it("waits while its archive cannot be read, and relocates once it can", async () => {
            const { app, t0, lost } = await lostDatabase(0);
            vi.mocked(backupStorageService.archiveEnd).mockRejectedValue(new Error("The storage did not answer."));
            vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
            await volumeRelocationService.relocateLost([lost]);
            monotonic.mockReturnValue(MOVE_WAIT_MS.postgres);

            const waits = await volumeRelocationService.relocateLost([lost]);

            expect(waits.get(app.id)).toContain("can't read its continuous Backups");
            expect(await db().serverLossRecovery.count()).toBe(0);

            vi.mocked(backupStorageService.archiveEnd).mockResolvedValue({ at: t0, confirmedAt: t0 });
            expect((await volumeRelocationService.relocateLost([lost])).size).toBe(0);
            expect(await db().serverLossRecovery.findFirstOrThrow()).toMatchObject({ phase: "RESTORING" });
        });

        it("waits while the WAL its restore needs room for cannot be listed", async () => {
            const { app, lost } = await lostDatabase(0);
            vi.mocked(backupStorageService.walBytesAfter).mockRejectedValue(new Error("The storage did not answer."));
            const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
            await volumeRelocationService.relocateLost([lost]);
            monotonic.mockReturnValue(MOVE_WAIT_MS.postgres);

            const waits = await volumeRelocationService.relocateLost([lost]);

            expect(waits.get(app.id)).toContain("can't read its continuous Backups");
            expect(await db().serverLossRecovery.count()).toBe(0);
        });

        it("drops a database's ownership once it no longer streams WAL", async () => {
            const { app, policy } = await lostDatabase(0);
            await db().computeNode.updateMany({ data: { lostAt: null, lossConfirmedAt: null } });
            await db().backupPolicy.update({ where: { id: policy.id }, data: { enabled: false } });
            await volumeRelocationService.reconcileOwnership();
            expect(await db().workloadOwnership.count({ where: { workload: `postgres:${app.id}` } })).toBe(0);
        });
    });

    describe("Continuous PostgreSQL databases of one lost Server", () => {
        const TEN_GB = 10 * 1024;
        const tomorrow = () => new Date(Date.now() + 24 * 3_600_000);

        /** fake-server-1, whose databases move, and the two that may take them, with this much volume space. */
        async function threeServers(space: { b: number; c: number }) {
            fake = await startFakeAgent({ servers: 3 });
            const [source, b, c] = fake.servers as [FakeServer, FakeServer, FakeServer];
            const spaces = [100 * GIB, space.b, space.c];
            for (const [index, server] of [source, b, c].entries()) {
                await db().computeNode.update({
                    where: { id: server.id },
                    data: {
                        roles: ["general", "database"],
                        meshAddress: `10.192.38.${index + 4}/24`,
                        schedulable: true,
                    },
                });
                await serverStorageService.recordReport(server.id, report(spaces[index] as number));
            }
            return { source, b, c, computeId: fake.computeId };
        }

        /** Where the databases run, and the Storage Connection of their Backups. */
        async function placeFor(computeId: string) {
            const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: computeId } });
            const { project, environment } = await createTestProjectAndEnvironment(
                "server-loss",
                organizationId,
                computeId,
            );
            const storage = await db().objectStorageConnection.create({
                data: {
                    organizationId,
                    name: "Bucket",
                    bucketName: "backups",
                    endpoint: "https://s3.example.test",
                    region: "eu",
                    encryptedAccessKeyId: "key",
                    encryptedSecretKey: "secret",
                },
            });
            return { organizationId, computeId, project, environment, storageId: storage.id };
        }

        /** The database of this number: deployed and ready on the Server, with an hour-old Continuous Backup. */
        async function databaseOn(
            serverId: string,
            { project, environment, ...place }: Awaited<ReturnType<typeof placeFor>>,
            number: number,
            size: number,
        ) {
            const app = await db().app.create({
                data: {
                    name: `ledger-${number}`,
                    appType: "POSTGRES",
                    projectId: project.id,
                    environmentId: environment.id,
                },
            });
            const volume = await db().appVolume.create({
                data: {
                    appId: app.id,
                    containerMountPath: "/var/lib/fp-postgres",
                    size,
                    imageSize: size,
                    serverId,
                    state: "READY",
                },
            });
            const deploymentId = `ledger-deployment-${number}`;
            await db().appDeployment.create({
                data: { id: deploymentId, appId: app.id, encryptedApp: "unused", forceBuild: false, trigger: "deploy" },
            });
            await sealedArtifactService.sealDeployment(
                deploymentId,
                place.computeId,
                protocolV1Fixture<SealedBundle>("sealed-bundle.json"),
            );
            await workloadDesiredService.saveSpec(
                deploymentId,
                appRuntimeSpec(
                    createTestApp({ appType: "POSTGRES", appPorts: [{ port: 5432 }] } as never),
                    `postgres:18@sha256:${"e".repeat(64)}`,
                    [{ volume: volume.handle, path: "/var/lib/fp-postgres", readOnly: false, snapshot: null }],
                ),
            );
            await db().replica.create({
                data: {
                    id: `r-ledger-${number}`,
                    appId: app.id,
                    environmentId: environment.id,
                    deploymentId,
                    serverId,
                    ready: true,
                },
            });
            await backup({ ...place, app, volume }, "POSTGRES_PHYSICAL", new Date(Date.now() - 3_600_000));
            return { app, volume };
        }

        /** The source, gone for the lease rule's wait and 20 seconds, as the other Servers confirm. */
        async function loseConfirmed(source: FakeServer, confirming: FakeServer[]) {
            const [clock] = await db().$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS "now"`;
            const t0 = new Date(clock.now.getTime() - MOVE_WAIT_MS.postgres - 20_000);
            await lose(source, true, t0);
            await db().computeNode.update({
                where: { id: source.id },
                data: { netTakeover: confirming.map(({ id }) => id) },
            });
            for (const member of confirming) {
                await member.report(
                    member.journal.heartbeat({
                        watchingMs: 3_600_000,
                        contacts: [{ server: source.id, ageMs: MOVE_WAIT_MS.postgres + 60_000 }],
                        epochs: [],
                        generation: 0,
                    }),
                );
            }
            return {
                id: source.id,
                name: "fake-server-1",
                lostAt: t0,
                signals: LOST,
                disturbed: false,
                observingSince: new Date(clock.now.getTime() - 3_600_000),
            };
        }

        /** Databases of these sizes (MiB) on fake-server-1, whose Backups end 30 seconds after it was lost. */
        async function lostDatabases(sizes: [number, ...number[]], space: { b: number; c: number }) {
            const { source, b, c, computeId } = await threeServers(space);
            const place = await placeFor(computeId);
            const databases: Awaited<ReturnType<typeof databaseOn>>[] = [];
            for (const [index, size] of sizes.entries())
                databases.push(await databaseOn(source.id, place, index + 1, size));
            await volumeRelocationService.reconcileOwnership();
            for (const server of [source, b, c]) {
                await agentWorkService.deliver(server.id);
                await server.report(server.journal.snapshot());
                await server.report(server.journal.heartbeat());
            }
            const lost = await loseConfirmed(source, [b, c]);
            vi.spyOn(backupStorageService, "walBytesAfter").mockResolvedValue(0);
            const confirmedAt = new Date(lost.lostAt.getTime() + 30_000);
            vi.spyOn(backupStorageService, "archiveEnd").mockResolvedValue({ at: confirmedAt, confirmedAt });
            const [{ volume }] = databases as [(typeof databases)[number]];
            vi.spyOn(postgresPhysicalRestoreService, "plan").mockResolvedValue({
                volumeId: volume.id,
                environmentId: place.environment.id,
                recoveryMode: "LATEST",
                recoveryTargetTime: undefined,
            });
            vi.spyOn(postgresPhysicalRestoreService, "taskSpec").mockResolvedValue({} as never);
            // The lease rule's wait passes on the worker's own clock.
            const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
            const leaseWaits = await volumeRelocationService.relocateLost([lost]);
            monotonic.mockReturnValue(MOVE_WAIT_MS.postgres);
            return { source, b, c, computeId, databases, lost, leaseWaits };
        }

        const stuckAlert = (appId: string) =>
            db().alert.findFirstOrThrow({ where: { kind: "STUCK_ON_LOST_SERVER", appId, resolvedAt: null } });

        it("places each database in the room left by those relocating already, and says when none has room", async () => {
            const { b, c, computeId, databases, lost, leaseWaits } = await lostDatabases([TEN_GB, TEN_GB], {
                b: 2 * GIB,
                c: 12 * GIB,
            });
            // While the lease rule's wait runs, each database says it moves by itself once the wait is over.
            expect([...leaseWaits.keys()].toSorted()).toEqual(databases.map(({ app }) => app.id).toSorted());
            for (const words of leaseWaits.values()) {
                expect(words).toMatch(
                    /^If fake-server-1 is still gone at .+, Fastploy then restores the database on another Server/,
                );
            }

            const waits = await volumeRelocationService.relocateLost([lost]);

            const [placed, ...more] = await db().serverLossRecovery.findMany();
            expect(more).toEqual([]);
            expect(placed).toMatchObject({ kind: "AUTOMATIC", phase: "RESTORING", targetServerId: c.id });
            const waiting = databases.find(({ app }) => app.id !== placed?.appId)?.app.id ?? "";
            // Before its Server answered, the restore under way holds the room it needs.
            await volumeRelocationService.relocateLost([lost]);
            expect(await db().serverLossRecovery.count()).toBe(1);
            expect([...waits.keys()]).toEqual([waiting]);
            await runtimeAlertsService.checkLostServers([lost], new Set([computeId]), waits);
            const { detail } = await stuckAlert(waiting);
            expect(detail).toContain(
                "No Server that confirmed fake-server-1 is gone has room for its 10 GB of Volumes (the most room is 2 GB, on",
            );
            expect(detail).not.toContain("never moves data by itself");

            // Once another Server has room, the database relocates there.
            await serverStorageService.recordReport(b.id, report(20 * GIB));
            expect((await volumeRelocationService.relocateLost([lost])).size).toBe(0);
            expect(await db().serverLossRecovery.findFirstOrThrow({ where: { appId: waiting } })).toMatchObject({
                phase: "RESTORING",
                targetServerId: b.id,
            });
        });

        it("takes a nearly full database only where its restore has room, not just its Volume", async () => {
            const { b, c, databases, lost } = await lostDatabases([1024], { b: 1.5 * GIB, c: 1.6 * GIB });
            const [database] = databases;
            assert.isDefined(database);
            await db().backupArtifact.updateMany({
                data: { rawSizeBytes: BigInt(900 * MIB), fileBytes: BigInt(880 * MIB) },
            });
            vi.mocked(backupStorageService.walBytesAfter).mockResolvedValue(512 * MIB);

            const waits = await volumeRelocationService.relocateLost([lost]);
            expect(waits.get(database.app.id)).toMatch(
                /has room for its 1\.8\d? GB of Volumes \(the most room is 1\.6 GB, on fake-server-3\)/,
            );
            expect(await db().serverLossRecovery.count()).toBe(0);

            await serverStorageService.recordReport(b.id, report(3 * GIB));
            expect((await volumeRelocationService.relocateLost([lost])).size).toBe(0);
            const created = await next(b, "volume.create", new Set());
            // The database no larger than its Volume, its WAL beside it, a twentieth and 256 MiB.
            expect(created.payload).toMatchObject({ sizeBytes: Math.ceil(1536 * 1.05 + 256) * MIB });
            expect(c.operations("volume.create")).toEqual([]);
        });

        it("holds a restored Volume back while its Server deletes the images whose room it was promised", async () => {
            const { c, lost } = await lostDatabases([TEN_GB], { b: 2 * GIB, c: 12 * GIB });
            // A moved Volume's old image, kept a day: the Agent counts it until it is deleted.
            await db().volumeDeletion.create({
                data: { handle: "moved-away", serverId: c.id, sizeBytes: BigInt(4 * GIB), notBefore: tomorrow() },
            });
            const seen = new Set<string>();

            await volumeRelocationService.relocateLost([lost]);

            const restore = await db().restoreRun.findFirstOrThrow({ where: { targetServerId: c.id } });
            const deletion = await next(c, "volume.delete", seen);
            expect(deletion.payload).toEqual({ volume: "moved-away" });
            expect(c.operations("volume.create")).toEqual([]);
            await succeed(c, deletion);
            expect((await next(c, "volume.create", seen)).payload).toMatchObject({ volume: restore.replacementHandle });
        });

        it("makes a restored Volume its Server refused for room again once the images queued there are gone", async () => {
            const { c, lost } = await lostDatabases([TEN_GB], { b: 2 * GIB, c: 16 * GIB });
            await db().volumeDeletion.create({
                data: { handle: "moved-away", serverId: c.id, sizeBytes: BigInt(3 * GIB), notBefore: tomorrow() },
            });
            const seen = new Set<string>();
            await volumeRelocationService.relocateLost([lost]);
            const recovery = await db().serverLossRecovery.findFirstOrThrow({ include: { restores: true } });
            const restoreId = recovery.restores[0]?.id ?? "";
            const handle = recovery.restores[0]?.replacementHandle;
            const created = await next(c, "volume.create", seen);
            expect(created.payload).toMatchObject({ volume: handle });

            await c.sendResult({
                workId: created.id,
                attempt: 1,
                state: "FAILED",
                output: null,
                error: "a Volume of 10 GB does not fit: the Volumes on this Server already take 9 GB of its 16 GB",
                data: null,
            });
            await volumeRelocationService.reconcileOpen();

            expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restoreId } })).toMatchObject({
                status: "RUNNING",
                volumePhase: "CREATING",
            });
            expect((await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recovery.id } })).phase).toBe(
                "RESTORING",
            );
            // The kept image goes at once, and the restored Volume is made again once it is gone.
            const deletion = await next(c, "volume.delete", seen);
            expect(deletion.payload).toEqual({ volume: "moved-away" });
            expect(c.operations("volume.create").filter(({ id }) => !seen.has(id))).toEqual([]);
            await succeed(c, deletion);
            const again = await next(c, "volume.create", seen);
            expect(again.payload).toMatchObject({ volume: handle });
            await succeed(c, again, { sizeBytes: 10 * GIB });
            expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restoreId } })).toMatchObject({
                status: "RUNNING",
                volumePhase: "RESTORING",
                errorMessage: null,
            });
        });

        it("tries a relocation that failed before its swap again, after a wait, on a Server that can take it", async () => {
            const { b, c, computeId, databases, lost } = await lostDatabases([TEN_GB], {
                b: 12 * GIB,
                c: 16 * GIB,
            });
            const [ledger] = databases;
            await volumeRelocationService.relocateLost([lost]);
            const first = await db().serverLossRecovery.findFirstOrThrow();
            expect(first.targetServerId).toBe(c.id);

            // Its target is lost before the restore finished.
            await db().computeNode.update({ where: { id: c.id }, data: { lostAt: new Date() } });
            await volumeRelocationService.reconcileOpen();
            expect(await db().serverLossRecovery.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
                phase: "FAILED",
                error: expect.stringContaining("fake-server-3, where it was being restored, stopped responding."),
            });

            const waits = await volumeRelocationService.relocateLost([lost]);
            expect(await db().serverLossRecovery.count()).toBe(1);
            await runtimeAlertsService.checkLostServers([lost], new Set([computeId]), waits);
            expect((await stuckAlert(ledger?.app.id ?? "")).detail).toMatch(
                /Restoring it on another Server by itself failed: fake-server-3, where it was being restored, stopped responding\. .*Fastploy tries again at /,
            );
            // A restarted worker waits out the lease rule again, and the failure keeps its words meanwhile.
            vi.mocked(performance.now).mockReturnValue(0);
            const restarted = (await volumeRelocationService.relocateLost([lost])).get(ledger?.app.id ?? "") ?? "";
            expect(restarted).toMatch(/Restoring it on another Server by itself failed: .*Fastploy tries again at /);
            // Not before the lease rule's wait, which started again, is over.
            const retryAt = /tries again at (\d+ \w+ \d{4}, \d\d:\d\d(?::\d\d)?) UTC/.exec(restarted)?.[1] ?? "";
            expect(new Date(`${retryAt} UTC`).getTime()).toBeGreaterThanOrEqual(
                Date.now() + MOVE_WAIT_MS.postgres - 120_000,
            );
            vi.mocked(performance.now).mockReturnValue(MOVE_WAIT_MS.postgres);

            // Once the wait passed it is tried again, on a Server that can take it, its old copy still kept apart.
            await db().serverLossRecovery.update({
                where: { id: first.id },
                data: { finishedAt: new Date(Date.now() - 5 * 60_000) },
            });
            await volumeRelocationService.relocateLost([lost]);
            const second = await db().serverLossRecovery.findFirstOrThrow({ where: { id: { not: first.id } } });
            expect(second).toMatchObject({ kind: "AUTOMATIC", phase: "RESTORING", targetServerId: b.id });
            expect(
                await db().returnedVolume.findUniqueOrThrow({ where: { handle: ledger?.volume.handle ?? "" } }),
            ).toMatchObject({ serverId: lost.id, recoveryId: second.id, returnedAt: null });
        });

        describe("whose Server comes back", () => {
            /** One database, its automatic restore begun on `c`. */
            async function relocating() {
                const state = await lostDatabases([TEN_GB], { b: 12 * GIB, c: 16 * GIB });
                const [database] = state.databases;
                if (!database) throw new Error("one database");
                await volumeRelocationService.relocateLost([state.lost]);
                const recovery = await db().serverLossRecovery.findFirstOrThrow({ include: { restores: true } });
                return { ...state, ...database, recovery, restoreId: recovery.restores[0]?.id ?? "" };
            }

            type Relocating = Awaited<ReturnType<typeof relocating>>;

            /**
             * What the Agent on the lost Server goes by: it runs the database only when its document holds the Replica,
             * no peer answers that the Volume moved and, having once heard that it did, the document gives it the Volume
             * at an epoch above that answer's (agent/internal/runtime/lease.go).
             */
            async function heldBy({ source, computeId, volume }: Pick<Relocating, "source" | "computeId" | "volume">) {
                const workload = `volume:${volume.handle}`;
                const document = (await workloadDesiredService.desiredFor(source.id)).document();
                return {
                    replicas: document.replicas.map(({ id, state }) => `${id} ${state}`),
                    movedAt: (await moved(computeId)).find((entry) => entry.workload === workload)?.epoch,
                    ownedAt: document.ownership.find((entry) => entry.workload === workload)?.epoch,
                };
            }

            /** The target refuses the restored Volume's image for good. */
            async function failBeforeSwap({ c }: Relocating) {
                const created = await next(c, "volume.create", new Set());
                await c.sendResult({
                    workId: created.id,
                    attempt: 1,
                    state: "FAILED",
                    output: null,
                    error: "no space left",
                    data: null,
                });
                await volumeRelocationService.reconcileOpen();
            }

            async function restoreAndSwap({ c, restoreId }: Relocating) {
                await succeed(c, await next(c, "volume.create", new Set()), { sizeBytes: 10 * GIB });
                await volumeRestoreService.reconcile(restoreId);
                await runnerEnded(restoreId, { action: "PHYSICAL_RESTORE", recoveredLsn: "0/3000060" });
                await volumeRelocationService.reconcileOpen();
            }

            const retryDue = (recoveryId: string) =>
                db().serverLossRecovery.update({
                    where: { id: recoveryId },
                    data: { finishedAt: new Date(Date.now() - 5 * 60_000) },
                });

            it("starts again on its Server once the restore elsewhere failed before its swap", async () => {
                const state = await relocating();
                const { app, source, recovery } = state;
                const fenced = await heldBy(state);
                expect(fenced.movedAt).toBeGreaterThan(0);

                await failBeforeSwap(state);
                expect(await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recovery.id } })).toMatchObject({
                    phase: "FAILED",
                });
                await comeBack(source);
                await source.report(source.journal.heartbeat());

                const back = await heldBy(state);
                expect(back).toMatchObject({ replicas: ["r-ledger-1 RUN"], movedAt: undefined });
                expect(back.ownedAt).toBeGreaterThan(fenced.movedAt ?? 0);
                expect(await volumeRelocationService.returnedOf(app.id)).toEqual([]);
                expect(await volumeRelocationService.workFor(source.id)).toEqual([]);
                expect(
                    await db().appEvent.findFirstOrThrow({
                        where: { appId: app.id, reason: "RESTORE_ELSEWHERE_FAILED" },
                    }),
                ).toMatchObject({
                    message: expect.stringContaining("it runs there again once fake-server-1 is back."),
                });
                expect(await volumeRelocationService.optionsFor(recovery.organizationId, app.id)).toMatchObject({
                    lostServer: null,
                    recovery: { phase: "FAILED", swapped: false },
                });
            });

            it("starts again when the control plane stopped between recording the failure and giving it back", async () => {
                const state = await relocating();
                await db().serverLossRecovery.update({
                    where: { id: state.recovery.id },
                    data: { phase: "FAILED", error: "no space left", finishedAt: new Date() },
                });
                await comeBack(state.source);

                await volumeRelocationService.reconcileOpen();

                expect(await heldBy(state)).toMatchObject({
                    replicas: ["r-ledger-1 RUN"],
                    movedAt: undefined,
                    ownedAt: expect.any(Number),
                });
                expect(await db().restoreRun.findUniqueOrThrow({ where: { id: state.restoreId } })).toMatchObject({
                    status: "FAILED",
                    activeTargetKey: null,
                });
            });

            it("stays apart while its Compute is held after a restore of the control plane", async () => {
                const state = await relocating();
                await db().serverLossRecovery.update({ where: { id: state.recovery.id }, data: { phase: "FAILED" } });
                await db().compute.update({ where: { id: state.computeId }, data: { restoreHeldSince: new Date() } });
                await volumeRelocationService.reconcileOpen();
                expect((await heldBy(state)).movedAt).toBeGreaterThan(0);
            });

            it("never starts there while a restore elsewhere is open, a later try included", async () => {
                const state = await relocating();
                const { source, volume, recovery, lost } = state;
                await volumeRelocationService.reconcileOpen();
                expect(await heldBy(state)).toEqual({
                    replicas: [],
                    movedAt: expect.any(Number),
                    ownedAt: undefined,
                });

                await failBeforeSwap(state);
                const between = await heldBy(state);
                expect(between.movedAt).toBeUndefined();
                await retryDue(recovery.id);
                await volumeRelocationService.relocateLost([lost]);
                expect(await db().serverLossRecovery.count({ where: { phase: "RESTORING" } })).toBe(1);

                await comeBack(source);
                // Its Agent still reports the epoch at which it held the Volume before the later try.
                await source.report(
                    source.journal.heartbeat({
                        ...source.journal.lease,
                        epochs: [{ workload: `volume:${volume.handle}`, epoch: between.ownedAt ?? 0, held: true }],
                    }),
                );
                await volumeRelocationService.reconcileOwnership();
                await volumeRelocationService.reconcileOpen();

                const open = await heldBy(state);
                expect(open).toMatchObject({ replicas: [], ownedAt: undefined });
                expect(open.movedAt).toBeGreaterThan(between.ownedAt ?? 0);
            });

            it("never starts there after the swap, even when the restore fails later", async () => {
                const state = await relocating();
                const { c, app, source, volume, recovery } = state;
                await restoreAndSwap(state);
                expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
                    serverId: c.id,
                });
                await db().serverLossRecovery.update({
                    where: { id: recovery.id },
                    data: { phase: "FAILED", error: "its Backup did not restore", finishedAt: new Date() },
                });
                await comeBack(source);

                await volumeRelocationService.reconcileOpen();
                await volumeRelocationService.reconcileOwnership();

                expect(await heldBy(state)).toEqual({
                    replicas: [],
                    movedAt: expect.any(Number),
                    ownedAt: undefined,
                });
                expect(await volumeRelocationService.workFor(source.id)).toEqual([
                    { kind: "volume.return", source: `return:${volume.handle}`, payload: { volume: volume.handle } },
                ]);
                expect(
                    (await volumeRelocationService.optionsFor(recovery.organizationId, app.id)).recovery,
                ).toMatchObject({ phase: "FAILED", swapped: true });
            });

            it.each([
                {
                    how: "renewed its lease",
                    back: async (source: FakeServer) => {
                        expect((await source.report(source.journal.heartbeat())).status).toBe(200);
                        await db().agentSession.updateMany({
                            where: { serverId: source.id },
                            data: { closedAt: new Date() },
                        });
                    },
                },
                { how: "connected", back: async () => undefined },
            ])("begins no later try once its Server $how after the verdict", async ({ back }) => {
                const state = await relocating();
                const { source, recovery, lost } = state;
                await failBeforeSwap(state);
                await retryDue(recovery.id);
                // The archive is read after the lease rule's verdict and before the restore begins.
                vi.mocked(backupStorageService.archiveEnd).mockImplementationOnce(async () => {
                    await connectAgain(source);
                    await back(source);
                    return { at: new Date(), confirmedAt: new Date() };
                });
                const told = vi.spyOn(console, "error").mockImplementation(() => undefined);

                await volumeRelocationService.relocateLost([lost]);

                expect(told).toHaveBeenCalledWith(
                    expect.stringContaining("were not relocated"),
                    expect.objectContaining({ message: expect.stringContaining("is connected again") }),
                );
                expect(await db().serverLossRecovery.count()).toBe(1);
                expect(await heldBy(state)).toMatchObject({
                    replicas: ["r-ledger-1 RUN"],
                    movedAt: undefined,
                    ownedAt: expect.any(Number),
                });
            });

            it("waits for a renewal under way before it begins a later try, then begins none", async () => {
                const state = await relocating();
                const { source, recovery, lost } = state;
                await failBeforeSwap(state);
                await retryDue(recovery.id);
                vi.spyOn(console, "error").mockImplementation(() => undefined);
                const commit = Promise.withResolvers<void>();
                const renewing = Promise.withResolvers<void>();
                const renewal = db().$transaction(async (tx) => {
                    await tx.serverLease.update({ where: { serverId: source.id }, data: { renewedAt: new Date() } });
                    renewing.resolve();
                    await commit.promise;
                });
                await renewing.promise;
                // The verdict reads the last committed renewal, so only the restore's own transaction meets this one.
                const trying = volumeRelocationService.relocateLost([lost]);
                await vi.waitFor(async () => {
                    const [waiting] = await db().$queryRaw<{ count: number }[]>`
                        SELECT count(*)::int AS "count" FROM pg_stat_activity
                        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
                    expect(waiting?.count).toBeGreaterThan(0);
                }, 15_000);
                commit.resolve();
                await Promise.all([renewal, trying]);

                expect(await db().serverLossRecovery.count()).toBe(1);
                expect((await heldBy(state)).movedAt).toBeUndefined();
            });

            it("ignores what the target still does with work it took before the failure", async () => {
                const state = await relocating();
                const { c, source, volume, recovery, restoreId } = state;
                const created = await next(c, "volume.create", new Set());
                await db().computeNode.update({ where: { id: c.id }, data: { lostAt: new Date() } });
                await volumeRelocationService.reconcileOpen();
                await comeBack(source);

                await succeed(c, created, { sizeBytes: 10 * GIB });
                await volumeRestoreService.reconcile(restoreId);
                await volumeRelocationService.reconcileOpen();

                expect(await db().serverLossRecovery.findUniqueOrThrow({ where: { id: recovery.id } })).toMatchObject({
                    phase: "FAILED",
                });
                expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
                    handle: volume.handle,
                    serverId: source.id,
                });
                expect(await heldBy(state)).toMatchObject({ replicas: ["r-ledger-1 RUN"], movedAt: undefined });
            });

            it("forgets that its Server was given the Volume back once the Volume has another image", async () => {
                const state = await relocating();
                await failBeforeSwap(state);
                expect((await heldBy(state)).ownedAt).toBeGreaterThan(0);
                await db().appVolume.update({ where: { id: state.volume.id }, data: { handle: "another-image" } });
                await volumeRelocationService.reconcileOwnership();
                expect((await heldBy(state)).ownedAt).toBeUndefined();
            });

            it("says in its Alert that it is being restored elsewhere", async () => {
                const { app, computeId, lost } = await relocating();
                await runtimeAlertsService.checkLostServers([lost], new Set([computeId]), new Map());
                const { detail } = await stuckAlert(app.id);
                expect(detail).toContain("Fastploy is restoring it on fake-server-3, where it starts next.");
                expect(detail).not.toContain("It runs again when");
            });
        });
    });
});

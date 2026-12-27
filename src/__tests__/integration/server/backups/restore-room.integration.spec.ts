const mocks = vi.hoisted(() => ({ stopAll: vi.fn() }));

import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import backupStorageService from "@/server/backups/backup-storage.service";
import backupVerificationService from "@/server/backups/backup-verification.service";
import backupVerificationReconcilerService from "@/server/backups/backup-verification-reconciler.service";
import postgresPhysicalRestoreService from "@/server/backups/postgres-physical-restore.service";
import volumeRestoreService from "@/server/backups/volume-restore.service";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import rolloutService from "@/server/runtime/rollout.service";
import volumeService from "@/server/runtime/volume.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";

const GIB = 1024 ** 3;

/** A volume filesystem of 100 GiB with `freeGib` of it free, which its restore points take, not its images. */
function report(freeGib: number): StorageReport {
    return {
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
    };
}

/**
 * Where a restore and a Test restore of a Volume Backup of 10 GiB may write, against PostgreSQL and FakeAgents that
 * report how full their Servers are: 11 GiB with the files' blocks, and a reserve the Server keeps beside them.
 */
describe("The room of a restore", () => {
    const ctx = createPrismaTestContext("restore-room");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "restore-room-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "restore-room-integration-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        vi.spyOn(rolloutService, "stopAll").mockImplementation(mocks.stopAll);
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
        mocks.stopAll.mockReset();
    });
    afterAll(closeListenConnection);

    /** Servers with so much free, the first holding an App's 20 GiB Volume, and two Backups of it of 10 GiB each. */
    async function setup(...freeGib: number[]) {
        fake = await startFakeAgent({ servers: freeGib.length });
        for (const [index, server] of fake.servers.entries()) {
            await db().computeNode.update({
                where: { id: server.id },
                data: { roles: ["general", "database"], schedulable: true },
            });
            await serverStorageService.recordReport(server.id, report(freeGib[index] ?? 0));
        }
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "restore-room",
            organizationId,
            fake.computeId,
        );
        const app = await db().app.create({
            data: { name: "notes", projectId: project.id, environmentId: environment.id },
        });
        const volume = await db().appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: "/data",
                size: 20 * 1024,
                imageSize: 20 * 1024,
                serverId: fake.servers[0]?.id,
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
        const policy = await db().backupPolicy.create({
            data: {
                organizationId,
                computeId: fake.computeId,
                environmentId: environment.id,
                appId: app.id,
                volumeId: volume.id,
                storageConnectionId: storage.id,
                name: "notes /data daily",
                kind: "VOLUME",
                schedule: "30 3 * * *",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
            },
        });
        const backups: string[] = [];
        for (const key of ["first", "second"]) {
            const run = await db().backupRun.create({
                data: {
                    organizationId,
                    computeId: fake.computeId,
                    policyId: policy.id,
                    status: "COMPLETED",
                    artifact: {
                        create: {
                            kind: "VOLUME",
                            objectKey: `runs/${key}/artifact.data`,
                            completedAt: new Date(),
                            fileBytes: BigInt(10 * GIB),
                            fileCount: 1000,
                        },
                    },
                },
                include: { artifact: true },
            });
            backups.push(run.artifact?.id ?? "");
        }
        const [backup = "", other = ""] = backups;
        return { organizationId, servers: fake.servers, volume, policyId: policy.id, backup, other };
    }

    const testOf = (id: string) => db().backupVerification.findUniqueOrThrow({ where: { id } });

    async function imageMade(server: FakeServer) {
        await agentWorkService.deliver(server.id);
        const [item] = server.operations("volume.create");
        if (!item) throw new Error(`${server.id} was asked for no Volume.`);
        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "SUCCEEDED",
            output: null,
            error: null,
            data: null,
        });
    }

    it("tests a Backup on another Server when the Volume's own has no room beside its reserve", async () => {
        const { organizationId, servers, backup } = await setup(30, 60);

        const { id } = await backupVerificationService.start(organizationId, backup);

        const test = await testOf(id);
        expect(test).toMatchObject({ status: "PENDING", serverId: servers[1]?.id, errorMessage: null });
        expect(Number(test.volumeBytes)).toBeGreaterThan(11 * GIB);
        expect(Number(test.volumeBytes)).toBeLessThan(12 * GIB);
    });

    it("tests a Backup on the Volume's own Server when that has room", async () => {
        const { organizationId, servers, backup } = await setup(40, 90);

        const { id } = await backupVerificationService.start(organizationId, backup);

        expect((await testOf(id)).serverId).toBe(servers[0]?.id);
    });

    it("refuses a Test restore no Server has room for, with the sizes, and makes nothing", async () => {
        const { organizationId, servers, backup } = await setup(30, 25);

        await expect(backupVerificationService.start(organizationId, backup)).rejects.toThrow(
            /^Testing this Backup needs 11(\.\d+)? GB of free Volume space on a Server, and none has that much to spare: \S+ has 10 GB, \S+ has 5 GB, with a fifth of its Volume space kept free\./,
        );

        const [test] = await db().backupVerification.findMany();
        expect(test).toMatchObject({ status: "FAILED", errorCode: "NO_ROOM_TO_TEST", volumeHandle: null });
        for (const server of servers) {
            await agentWorkService.deliver(server.id);
            expect(server.operations("volume.create")).toEqual([]);
        }
    });

    it("waits for another Test restore to give its room back, then runs", async () => {
        const { organizationId, servers, backup, other } = await setup(35);
        const first = await backupVerificationService.start(organizationId, backup);

        const second = await backupVerificationService.start(organizationId, other);

        expect(await testOf(second.id)).toMatchObject({
            status: "PENDING",
            serverId: null,
            errorMessage: expect.stringMatching(
                /^Waiting for other test restores on \S+ to give their disk space back\.$/,
            ),
        });
        await backupVerificationReconcilerService.reconcileOpen();
        expect((await testOf(second.id)).serverId).toBeNull();

        await db().backupVerification.update({
            where: { id: first.id },
            data: { status: "COMPLETED", activeKey: null, finishedAt: new Date() },
        });
        await backupVerificationReconcilerService.reconcileOpen();
        await backupVerificationReconcilerService.reconcileOpen();
        expect(await testOf(second.id)).toMatchObject({ serverId: servers[0]?.id, errorMessage: null });
    });

    it("lets scheduled Test restores wait for their Server's update, with no Alert, and only the newest", async () => {
        const { organizationId, servers, policyId, backup, other } = await setup(60);
        const [server] = servers;
        assert.isDefined(server);
        await db().backupPolicy.update({
            where: { id: policyId },
            data: { verificationMode: "SCHEDULED", verificationSchedule: "30 4 * * *" },
        });
        // The update holds new Apps off its Server.
        await db().computeNode.update({ where: { id: server.id }, data: { schedulable: false } });
        const scheduled = { trigger: "SCHEDULED", scheduleSlot: new Date() } as const;

        const first = await backupVerificationService.start(organizationId, other, scheduled);
        const second = await backupVerificationService.start(organizationId, backup, scheduled);
        const again = await backupVerificationService.start(organizationId, backup, scheduled);
        await db()
            .$executeRaw`UPDATE "BackupVerification" SET "createdAt" = now() - interval '3 days', "updatedAt" = now() - interval '3 days'`;
        await backupVerificationReconcilerService.reconcileOpen();
        await alertDetectionService.checkBackups();

        expect(await db().backupVerification.findMany({ select: { id: true, status: true } })).toEqual([
            { id: again.id, status: "PENDING" },
        ]);
        expect(new Set([first.id, second.id, again.id]).size).toBe(3);
        expect(await db().alert.count({ where: { kind: "BACKUP_FAILED" } })).toBe(0);
        // One someone asks for says what is in its way.
        await expect(backupVerificationService.start(organizationId, other)).rejects.toThrow(
            "No Server of this Compute can test a Backup now",
        );

        await db().computeNode.update({ where: { id: server.id }, data: { schedulable: true } });
        await backupVerificationReconcilerService.reconcileOpen();
        expect(await testOf(again.id)).toMatchObject({
            status: "PENDING",
            serverId: server.id,
            errorMessage: null,
        });
    });

    it("stops a Test restore whose Server runs low on space, and deletes its Volume", async () => {
        const { organizationId, servers, backup } = await setup(60);
        const [server] = servers;
        assert.isDefined(server);
        const { id } = await backupVerificationService.start(organizationId, backup);
        await imageMade(server);
        const running = await testOf(id);
        expect(running).toMatchObject({ status: "RUNNING", taskId: expect.any(String) });

        await serverStorageService.recordReport(server.id, report(9));
        await backupVerificationReconcilerService.reconcileOpen();

        expect(await testOf(id)).toMatchObject({
            status: "FAILED",
            errorCode: "SERVER_LOW_ON_SPACE",
            volumeHandle: null,
        });
        expect(await db().volumeDeletion.findUnique({ where: { handle: running.volumeHandle ?? "" } })).toMatchObject({
            serverId: server.id,
        });
        const task = await db().task.findUniqueOrThrow({ where: { id: running.taskId ?? "" } });
        expect(task.cancelRequestedAt ?? task.finishedAt).not.toBeNull();
    });

    it("refuses a restore its Server has no room for before any App stops, with the sizes", async () => {
        const { organizationId, volume, backup } = await setup(25);

        await expect(volumeRestoreService.start(organizationId, backup, volume.id)).rejects.toThrow(
            /^\S+ has 5 GB of Volume space to spare, with 20% kept free, and this restore needs 11(\.\d+)? GB beside the current Volume\. Nothing was changed\./,
        );

        expect(await db().restoreRun.count()).toBe(0);
        expect(mocks.stopAll).not.toHaveBeenCalled();
    });

    /** The App is a database with one full Backup of 15 GiB, and 8 GiB of WAL after it. */
    async function continuousDatabase(
        { organizationId, volume, policyId }: Awaited<ReturnType<typeof setup>>,
        recoveryMode: "RECOVERY_POINT" | "LATEST" | "POINT_IN_TIME",
    ) {
        const { appId, app } = await db().appVolume.findUniqueOrThrow({
            where: { id: volume.id },
            include: { app: true },
        });
        await db().backupPolicy.update({
            where: { id: policyId },
            data: { kind: "POSTGRES_PHYSICAL", volumeId: null },
        });
        const { artifact } = await db().backupRun.create({
            data: {
                organizationId,
                computeId: fake?.computeId ?? "",
                policyId,
                status: "COMPLETED",
                artifact: {
                    create: {
                        kind: "POSTGRES_PHYSICAL_FULL",
                        objectKey: "runs/full/artifact.data",
                        completedAt: new Date(),
                        walGeneration: 1,
                        timelineId: "1",
                        walEnd: "0/3000000",
                        codec: "ZSTD",
                        rawSizeBytes: BigInt(15 * GIB),
                        fileBytes: BigInt(15 * GIB),
                    },
                },
            },
            include: { artifact: true },
        });
        vi.spyOn(postgresPhysicalRestoreService, "assertArchiveReaches").mockResolvedValue();
        vi.spyOn(backupStorageService, "walBytesAfter").mockResolvedValue(8 * GIB);
        vi.spyOn(postgresPhysicalRestoreService, "plan").mockResolvedValue({
            volumeId: volume.id,
            environmentId: app.environmentId,
            recoveryMode,
        } as never);
        const artifactId = artifact?.id ?? "";
        return () => volumeRestoreService.startPostgres(organizationId, artifactId, appId, { mode: recoveryMode });
    }

    it.each([
        ["to its latest data", "LATEST"],
        ["to a chosen time", "POINT_IN_TIME"],
    ] as const)(
        "gives a database's restore %s room for the WAL it replays, however full its Volume is",
        async (_to, recoveryMode) => {
            const context = await setup(90);
            const start = await continuousDatabase(context, recoveryMode);

            const { id } = await start();

            const { imageSize } = await db().restoreRun.findUniqueOrThrow({ where: { id } });
            expect(imageSize).toBeGreaterThan(28 * 1024);
            expect(imageSize).toBeLessThan(30 * 1024);
            // The Server's other images find no room there meanwhile.
            const room = await volumeService.roomOn(db(), context.servers[0]?.id ?? "");
            expect(room).toBe(100 * GIB - 20 * GIB - (imageSize ?? 0) * 1024 ** 2);
        },
    );

    it("keeps a restored database's Volume at its size when that has room", async () => {
        const start = await continuousDatabase(await setup(90), "RECOVERY_POINT");

        const { id } = await start();

        expect((await db().restoreRun.findUniqueOrThrow({ where: { id } })).imageSize).toBe(20 * 1024);
    });

    it("refuses a larger image its Server has no room for before any App stops, with the sizes", async () => {
        const start = await continuousDatabase(await setup(35), "LATEST");

        await expect(start()).rejects.toThrow(
            /^\S+ has 25 GB of Volume space to spare, with 10% kept free, and this restore needs 29(\.\d+)? GB beside the current Volume\. Nothing was changed\./,
        );

        expect(await db().restoreRun.count()).toBe(0);
        expect(mocks.stopAll).not.toHaveBeenCalled();
    });

    it("starts a restore that leaves its Server the fifth that saving the Volume needs", async () => {
        const { organizationId, volume, backup } = await setup(35);

        const restore = await volumeRestoreService.start(organizationId, backup, volume.id);

        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restore.id } })).toMatchObject({
            status: "RUNNING",
        });
    });
});

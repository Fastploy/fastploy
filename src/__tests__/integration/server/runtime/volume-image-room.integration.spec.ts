const mocks = vi.hoisted(() => ({ redeploy: vi.fn() }));
// Starting the Apps again after a move deploys them, which these specs only count.
vi.mock("@/server/deployments/redeploy-as-last-ran.utils", () => ({ redeployAsLastRan: mocks.redeploy }));

import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import postgresUpgradeService from "@/server/apps/postgres-upgrade.service";
import backupStorageService from "@/server/backups/backup-storage.service";
import volumeVerificationService from "@/server/backups/volume-verification.service";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import rolloutService from "@/server/runtime/rollout.service";
import taskService from "@/server/runtime/task.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import volumeMoveService from "@/server/runtime/volume-move.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1";
import { volumesCopyZodModel } from "@/shared/agent-protocol/v1/work";

const GIB = 1024 * 1024 * 1024;
const KEPT = "moved-away";
const NO_ROOM = "a Volume of 3 GB does not fit: the Volumes on this Server already take 6 GB of its 8 GB";
const SENT = "a".repeat(64);
const RUNNER_IMAGE = `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`;

/** A storage report of an empty volume filesystem of 100 GiB. */
function report(): StorageReport {
    return {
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
    };
}

/**
 * The Agent's image store: it counts the image queued for deletion until it is deleted, so it refuses every image it
 * is asked to make beside it. A copy's receiver that fits runs until the spec ends it.
 */
function keepsTheQueuedImage(server: FakeServer) {
    const store = { kept: true };
    server.answer = (item) => {
        if (item.kind === "volume.delete") {
            store.kept = false;
            return { state: "SUCCEEDED" };
        }
        const receives =
            item.kind === "volumes.copy" && volumesCopyZodModel.parse(item.payload).direction === "receive";
        const makes = item.kind === "volume.create" || item.kind === "volume.clone" || receives;
        if (makes && store.kept) return { state: "FAILED", error: NO_ROOM };
        return { state: item.kind === "volumes.copy" ? "RUNNING" : "SUCCEEDED" };
    };
}

/**
 * Every image the control plane asks a Server to make, against PostgreSQL, the real Agent handlers and a FakeAgent
 * whose Server counts an image queued for deletion until it is gone: refused for room while that Server still has
 * images to delete, it waits, says so, and is made again once they are gone.
 */
describe("An image a Server refused for room while it deletes Volumes", () => {
    const ctx = createPrismaTestContext("volume-image-room");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "volume-image-room-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "volume-image-room-integration-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", RUNNER_IMAGE);
        mocks.redeploy.mockResolvedValue(true);
        vi.spyOn(rolloutService, "stopAll").mockResolvedValue(undefined);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        mocks.redeploy.mockReset();
    });

    /** Connected Servers with room, the last keeping a moved Volume's old image for a day; an App's 3 GiB Volume. */
    async function setup(servers: number, appType = "APP") {
        fake = await startFakeAgent({ servers });
        for (const [index, server] of fake.servers.entries()) {
            await db().computeNode.update({
                where: { id: server.id },
                data: { roles: ["general"], meshAddress: `10.192.39.${index + 4}/24`, schedulable: true },
            });
            await serverStorageService.recordReport(server.id, report());
        }
        const source = fake.servers[0] as FakeServer;
        const full = fake.servers.at(-1) as FakeServer;
        await db().volumeDeletion.create({
            data: {
                handle: KEPT,
                serverId: full.id,
                sizeBytes: BigInt(3 * GIB),
                notBefore: new Date(Date.now() + 24 * 3_600_000),
            },
        });
        keepsTheQueuedImage(full);
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "volume-image-room",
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
                serverId: source.id,
                state: "READY",
            },
        });
        return { organizationId, computeId: fake.computeId, source, full, app, volume };
    }

    /** The next operation of `kind` the Server takes that it did not take before. */
    async function next(server: FakeServer, kind: AgentWorkItem["kind"], seen: Set<string>) {
        await agentWorkService.deliver(server.id);
        const item = server.operations(kind).find(({ id }) => !seen.has(id));
        if (!item) throw new Error(`The Server received no ${kind} item.`);
        seen.add(item.id);
        return item;
    }

    const unseen = (server: FakeServer, kind: AgentWorkItem["kind"], seen: Set<string>) =>
        server.operations(kind).filter(({ id }) => !seen.has(id));

    /** The queued image goes at once, and nothing else is made on its Server until it is gone. */
    async function deletesTheQueuedImageFirst(server: FakeServer, kind: AgentWorkItem["kind"], seen: Set<string>) {
        const deletion = await next(server, "volume.delete", seen);
        expect(deletion.payload).toEqual({ volume: KEPT });
        expect(unseen(server, kind, seen)).toEqual([]);
        expect(await db().volumeDeletion.count()).toBe(0);
    }

    it("makes a Test restore's image again once its Server deleted the images queued there", async () => {
        const { organizationId, computeId, source, app, volume } = await setup(1);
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
                computeId,
                environmentId: app.environmentId,
                appId: app.id,
                volumeId: volume.id,
                storageConnectionId: storage.id,
                name: "Volume",
                kind: "VOLUME",
                schedule: "30 3 * * *",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
            },
        });
        const run = await db().backupRun.create({
            data: { organizationId, computeId, policyId: policy.id, status: "COMPLETED", startedAt: new Date() },
        });
        const artifact = await db().backupArtifact.create({
            data: { runId: run.id, kind: "VOLUME", objectKey: `runs/${run.id}/artifact.data`, completedAt: new Date() },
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
        vi.spyOn(taskService, "startOwn").mockImplementation(async (input) =>
            db().task.create({
                data: {
                    id: "verify-task",
                    appId: app.id,
                    environmentId: app.environmentId,
                    source: input.source,
                    serverId: source.id,
                    payload: {},
                    timeoutSeconds: input.timeoutSeconds,
                    state: "RUNNING",
                },
            }),
        );
        const verification = await volumeVerificationService.start(artifact.id, volume.id, {});
        const seen = new Set<string>();

        const refused = await next(source, "volume.create", seen);

        expect(refused.payload).toMatchObject({ volume: verification.volumeHandle });
        expect(await db().backupVerification.findUniqueOrThrow({ where: { id: verification.id } })).toMatchObject({
            status: "PENDING",
            errorMessage: `Server fake-server-1 is still deleting Volumes to make room for the Volume its Test restore writes.\n${NO_ROOM}`,
        });
        await deletesTheQueuedImageFirst(source, "volume.create", seen);
        expect((await next(source, "volume.create", seen)).payload).toMatchObject({
            volume: verification.volumeHandle,
        });
        expect(await db().backupVerification.findUniqueOrThrow({ where: { id: verification.id } })).toMatchObject({
            status: "RUNNING",
            taskId: "verify-task",
            errorMessage: null,
        });
    });

    it("makes a PostgreSQL upgrade's clone again once its Server deleted the images queued there", async () => {
        const { source, app, volume } = await setup(1, "POSTGRES");
        // The spec takes the upgrade only as far as its clone.
        vi.spyOn(postgresUpgradeService, "reconcile").mockResolvedValue(undefined);
        const snapshot = await db().volumeSnapshot.create({
            data: {
                name: "pre-upgrade",
                volumeId: volume.id,
                handle: volume.handle,
                serverId: source.id,
                kind: "PRE_UPGRADE",
                state: "READY",
                sizeBytes: BigInt(GIB),
            },
        });
        const upgrade = await db().postgresUpgrade.create({
            data: {
                appId: app.id,
                activeAppId: app.id,
                volumeId: volume.id,
                kind: "UPGRADE",
                fromMajor: 18,
                toMajor: 19,
                phase: "CLONING",
                snapshotId: snapshot.id,
                replacementHandle: "upgraded",
            },
        });
        const seen = new Set<string>();

        const refused = await next(source, "volume.clone", seen);

        expect(refused.payload).toMatchObject({ volume: "upgraded", snapshot: "pre-upgrade" });
        const waiting = `Server fake-server-1 is still deleting Volumes to make room for the database's copy.\n${NO_ROOM}`;
        expect(await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } })).toMatchObject({
            status: "RUNNING",
            phase: "CLONING",
            error: waiting,
        });
        expect((await postgresUpgradeService.status(app.id))?.latest).toMatchObject({
            phase: "CLONING",
            error: waiting,
        });
        await deletesTheQueuedImageFirst(source, "volume.clone", seen);
        expect((await next(source, "volume.clone", seen)).payload).toMatchObject({ volume: "upgraded" });
        expect(await db().postgresUpgrade.findUniqueOrThrow({ where: { id: upgrade.id } })).toMatchObject({
            status: "RUNNING",
            phase: "UPGRADING",
            error: null,
        });
    });

    it("makes a Volume move's copy again once its target deleted the images queued there, the sender with it", async () => {
        const { organizationId, source, full: target, app, volume } = await setup(2);
        await volumeMoveService.start(organizationId, volume.id, target.id);
        await volumeMoveService.reconcileOpen();
        const seen = new Set<string>();
        const copies = (server: FakeServer, direction: "send" | "receive") =>
            unseen(server, "volumes.copy", seen).filter(
                ({ payload }) => volumesCopyZodModel.parse(payload).direction === direction,
            );
        const copy = async (server: FakeServer, direction: "send" | "receive") => {
            await agentWorkService.deliver(server.id);
            const [item, ...more] = copies(server, direction);
            expect(more).toEqual([]);
            if (!item) throw new Error(`The Server received no ${direction} item.`);
            seen.add(item.id);
            return item;
        };
        const ended = async (server: FakeServer, item: { id: string }, outcome: string | { error: string }) => {
            const failed = typeof outcome !== "string";
            await server.sendResult({
                workId: item.id,
                attempt: 1,
                state: failed ? "FAILED" : "SUCCEEDED",
                output: null,
                error: failed ? outcome.error : null,
                data: failed ? null : { manifestSha256: outcome, files: 3, directories: 2, links: 1, bytes: 4096 },
            });
        };

        // Both go out at once: the sender already tries to reach the receiver when its Server refuses it.
        const send = await copy(source, "send");
        const refused = await copy(target, "receive");

        const move = await db().volumeMove.findFirstOrThrow({ include: { copies: true } });
        expect(refused.payload).toMatchObject({ volume: move.copies[0]?.targetHandle });
        expect(move).toMatchObject({ phase: "COPYING", error: null });
        expect(move.copies[0]?.error).toBeNull();
        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            serverId: source.id,
            stateError: `Server fake-server-2 is still deleting Volumes to make room for the Volume's copy.\n${NO_ROOM}`,
        });
        // The sender stops trying to reach a receiver that never listened: it goes again with the receiver.
        await ended(source, send, { error: `send volume ${volume.handle}: fake-server-2 could not be reached` });
        expect((await db().volumeMove.findFirstOrThrow({ include: { copies: true } })).copies[0]?.error).toBeNull();
        await agentWorkService.deliver(source.id);
        expect(copies(source, "send")).toEqual([]);

        await deletesTheQueuedImageFirst(target, "volumes.copy", seen);
        const receive = await copy(target, "receive");
        const sendAgain = await copy(source, "send");
        await ended(target, receive, SENT);
        await ended(source, sendAgain, SENT);

        expect(await db().volumeMove.findFirstOrThrow()).toMatchObject({ phase: "MOVED", error: null });
        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            serverId: target.id,
            movingSince: null,
            stateError: null,
        });
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeMove", expect.any(Date));
    });
});

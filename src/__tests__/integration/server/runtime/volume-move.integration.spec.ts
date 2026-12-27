import { volumesCopyZodModel } from "@/shared/agent-protocol/v1/work";

const mocks = vi.hoisted(() => ({ redeploy: vi.fn(), stopAll: vi.fn() }));
// Starting the Apps again deploys them, which these specs only count.
vi.mock("@/server/deployments/redeploy-as-last-ran.utils", () => ({ redeployAsLastRan: mocks.redeploy }));

import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import drainService from "@/server/runtime/drain.service";
import rolloutService from "@/server/runtime/rollout.service";
import volumeService from "@/server/runtime/volume.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import volumeMoveService from "@/server/runtime/volume-move.service";
import { SOURCE_KEPT_MS } from "@/server/runtime/volume-move.utils";

const GIB = 1024 * 1024 * 1024;
const SENT = "a".repeat(64);
const OTHER = "b".repeat(64);

/** A storage report of an empty volume filesystem this large. */
function report(sizeBytes: number): StorageReport {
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
    } as StorageReport;
}

/**
 * Volume moves between Servers against PostgreSQL, the real Agent handlers and a FakeAgent of two Servers:
 * a move ends with the Volume on the target, its old image kept on the source for a day, or back on the source with
 * the new image deleted; never on neither or both, whatever interrupts it.
 */
describe("A Volume move", () => {
    const ctx = createPrismaTestContext("volume-move");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "volume-move-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "volume-move-integration-gateway-key-0001");
        mocks.redeploy.mockResolvedValue(true);
        vi.spyOn(rolloutService, "stopAll").mockImplementation(mocks.stopAll);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        mocks.redeploy.mockReset();
        mocks.stopAll.mockReset();
    });

    /** Two connected Apps Servers with room; an App whose Volume is made on the first. */
    async function setup() {
        fake = await startFakeAgent({ servers: 2 });
        const [source, target] = fake.servers;
        if (!source || !target) throw new Error("two Servers");
        for (const [index, server] of [source, target].entries()) {
            await db().computeNode.update({
                where: { id: server.id },
                data: { roles: ["general", "database"], meshAddress: `10.192.37.${index + 4}/24`, schedulable: true },
            });
            await serverStorageService.recordReport(server.id, report(100 * GIB));
        }
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "volume-move",
            organizationId,
            fake.computeId,
        );
        const app = await db().app.create({
            data: { name: "shop", projectId: project.id, environmentId: environment.id },
        });
        const volume = await db().appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: "/data",
                size: 1024,
                imageSize: 1024,
                serverId: source.id,
                state: "READY",
            },
        });
        return { source, target, organizationId, app, volume, computeId: fake.computeId };
    }

    type Setup = Awaited<ReturnType<typeof setup>>;

    /** Starts the move and takes it to its copies, as the worker's tick does. */
    async function startCopying({ organizationId, volume, target }: Setup) {
        await volumeMoveService.start(organizationId, volume.id, target.id);
        await volumeMoveService.reconcileOpen();
        return db().volumeMove.findFirstOrThrow({ include: { copies: true } });
    }

    async function delivered(server: FakeServer, direction: "send" | "receive") {
        await agentWorkService.deliver(server.id);
        const items = server
            .operations("volumes.copy")
            .map((item) => ({ ...item, payload: volumesCopyZodModel.parse(item.payload) }))
            .filter((item) => item.payload.direction === direction);
        expect(items).toHaveLength(1);
        return items[0] as (typeof items)[number];
    }

    /** The Agent's copy ended: with the manifest it carried, or failed. */
    async function ended(server: FakeServer, item: { id: string }, manifest: string | { error: string }) {
        const failed = typeof manifest !== "string";
        const answer = await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: failed ? "FAILED" : "SUCCEEDED",
            output: null,
            error: failed ? manifest.error : null,
            data: failed ? null : { manifestSha256: manifest, files: 3, directories: 2, links: 1, bytes: 4096 },
        });
        expect(answer.status).toBe(200);
    }

    async function state(volumeId: string) {
        const volume = await db().appVolume.findUniqueOrThrow({ where: { id: volumeId } });
        const move = await db().volumeMove.findFirstOrThrow({ include: { copies: true } });
        const deletions = await db().volumeDeletion.findMany({ orderBy: { handle: "asc" } });
        return { volume, move, deletions };
    }

    /** The move ended back on the source: the Volume as it was, the new image (if made) to be deleted at once. */
    async function expectOnSource({ volume, source, target }: Setup, error: RegExp) {
        const now = await state(volume.id);
        expect(now.volume).toMatchObject({ serverId: source.id, handle: volume.handle, movingSince: null });
        expect(now.move).toMatchObject({ phase: "FAILED", error: expect.stringMatching(error) });
        expect(now.deletions.some(({ handle }) => handle === volume.handle)).toBe(false);
        for (const deletion of now.deletions)
            expect(deletion).toMatchObject({ serverId: target.id, handle: now.move.copies[0]?.targetHandle });
        expect(await db().appEvent.findMany({ where: { reason: "VOLUME_MOVE_FAILED" } })).toHaveLength(1);
        expect(now.move.appsStartedAt).toBeInstanceOf(Date);
        return now;
    }

    it("copies the Volume over wg0 with a token sealed to both Servers, swaps it once the manifests match, and keeps the old image a day", async () => {
        const setupped = await setup();
        const { source, target, volume, app } = setupped;
        const move = await startCopying(setupped);
        expect(move.phase).toBe("COPYING");
        const [copy] = move.copies;
        if (!copy) throw new Error("one copy");
        expect(copy.targetHandle).not.toBe(volume.handle);

        const send = await delivered(source, "send");
        const receive = await delivered(target, "receive");
        expect(send.payload).toMatchObject({
            volume: volume.handle,
            peer: "fake-server-2",
            peerAddress: "10.192.37.5:9850",
            sizeBytes: GIB,
        });
        expect(receive.payload).toMatchObject({
            volume: copy.targetHandle,
            peer: "fake-server-1",
            peerAddress: "10.192.37.4:9850",
            sizeBytes: GIB,
        });
        // Each Server opens the same one-time token.
        const sentToken = source.identity.open(Buffer.from(send.payload.sealedToken, "base64"));
        const receivedToken = target.identity.open(Buffer.from(receive.payload.sealedToken, "base64"));
        expect(sentToken.toString()).toBe(receivedToken.toString());
        expect(sentToken.length).toBeGreaterThan(30);
        // The new image takes room on the target, and is no stranger to quarantine.
        expect(await volumeService.roomOn(db(), target.id)).toBe(99 * GIB);
        expect(await volumeService.workFor(target.id)).toEqual([]);

        await ended(target, receive, SENT);
        expect((await state(volume.id)).move.phase).toBe("COPYING");
        await ended(source, send, SENT);

        const now = await state(volume.id);
        expect(now.move).toMatchObject({ phase: "MOVED", error: null });
        expect(now.move.copies[0]).toMatchObject({ sentManifest: SENT, receivedManifest: SENT });
        expect(now.volume).toMatchObject({ serverId: target.id, handle: copy.targetHandle, movingSince: null });
        const [kept] = now.deletions;
        expect(now.deletions).toHaveLength(1);
        expect(kept).toMatchObject({ serverId: source.id, handle: volume.handle });
        const keptFor = (kept?.notBefore?.getTime() ?? 0) - Date.now();
        expect(keptFor).toBeGreaterThan(SOURCE_KEPT_MS - 60_000);
        expect(keptFor).toBeLessThanOrEqual(SOURCE_KEPT_MS);
        expect(await db().appEvent.findMany({ where: { appId: app.id, reason: "VOLUME_MOVED" } })).toHaveLength(1);
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeMove", expect.any(Date));

        // The source deletes the old image only once the day passed.
        expect((await volumeService.workFor(source.id)).filter(({ kind }) => kind === "volume.delete")).toEqual([]);
        await db().volumeDeletion.update({ where: { handle: volume.handle }, data: { notBefore: new Date(0) } });
        expect(await volumeService.workFor(source.id)).toEqual([
            expect.objectContaining({ kind: "volume.delete", payload: { volume: volume.handle } }),
        ]);
        // Nothing more to do: another tick starts nothing again.
        await volumeMoveService.reconcileOpen();
        expect(mocks.redeploy).toHaveBeenCalledOnce();
    });

    it("says a drain copies an App's Volumes, not that the App starts elsewhere before it stops", async () => {
        const setupped = await setup();
        const { app, source, computeId } = setupped;
        await db().replica.create({
            data: {
                id: "replica-1",
                appId: app.id,
                environmentId: app.environmentId,
                serverId: source.id,
                phase: "RUNNING",
            },
        });
        await db().computeNode.update({
            where: { id: source.id },
            data: { drainingSince: new Date(), schedulable: false },
        });

        const progress = await drainService.progress(computeId, source.id, { moveVolumes: true });
        expect(progress).toEqual({ done: false, waiting: "Copying 1 group of Volumes to another Server." });
    });

    it("moves the Volume off a Server being removed, as its removal's drain does", async () => {
        const setupped = await setup();
        const { source, target, volume, computeId } = setupped;
        await db().computeNode.update({
            where: { id: source.id },
            data: { status: "DECOMMISSIONING", drainingSince: new Date(), schedulable: false },
        });

        const progress = await drainService.progress(computeId, source.id, { moveVolumes: true });
        // The Volume moves: the drain waits for the copy, with no reason it cannot.
        expect(progress).toEqual({ done: false, waiting: "Copying 1 group of Volumes to another Server." });
        await volumeMoveService.reconcileOpen();
        expect(await db().volumeMove.findFirstOrThrow()).toMatchObject({
            sourceServerId: source.id,
            targetServerId: target.id,
            phase: "COPYING",
        });
        expect((await delivered(source, "send")).payload).toMatchObject({ volume: volume.handle });
        await delivered(target, "receive");
    });

    it("lets a Server change its role and waits for its removal while a moved database's last Backups upload", async () => {
        const { app, source, target, volume, computeId } = await setup();
        await db().app.update({ where: { id: app.id }, data: { appType: "POSTGRES" } });
        const replica = (id: string, serverId: string, data: object) =>
            db().replica.create({ data: { id, appId: app.id, environmentId: app.environmentId, serverId, ...data } });
        await replica("replica-1", source.id, { phase: "RUNNING" });
        await expect(drainService.assertMovable(source.id, "node-1", { apps: true, databases: true })).rejects.toThrow(
            "shop keeps its data on node-1. Move it to another Server first.",
        );

        // The Volume moved: the database runs on the target, and its stream on the source uploads what it still holds.
        await db().replica.delete({ where: { id: "replica-1" } });
        await db().appVolume.update({ where: { id: volume.id }, data: { serverId: target.id } });
        await replica("replica-2", target.id, { phase: "RUNNING" });
        await replica("stream-1", source.id, { role: "BACKUP", desiredState: "DRAIN", drainingAt: new Date() });
        await expect(
            drainService.assertMovable(source.id, "node-1", { apps: true, databases: true }),
        ).resolves.toBeUndefined();

        const longAgo = new Date(Date.now() - 60 * 60_000);
        await db().computeNode.update({
            where: { id: source.id },
            data: { status: "DECOMMISSIONING", drainingSince: longAgo, schedulable: false },
        });
        const progress = await drainService.progress(computeId, source.id, { moveVolumes: true });
        expect(progress).toEqual({
            done: false,
            waiting: expect.stringMatching(/^Uploading the last continuous Backups of shop from here, until .+ UTC\.$/),
        });
        await db().replica.delete({ where: { id: "stream-1" } });
        expect(await drainService.progress(computeId, source.id, { moveVolumes: true })).toEqual({ done: true });
    });

    it("refuses a second move, a deploy and a restore while the Volume moves", async () => {
        const setupped = await setup();
        await startCopying(setupped);
        await expect(
            volumeMoveService.start(setupped.organizationId, setupped.volume.id, setupped.target.id),
        ).rejects.toThrow("This Volume is already moving.");
        const { default: appDeploymentService } = await import("@/server/deployments/app-deployment.service");
        await expect(appDeploymentService.assertNotHeld(setupped.app.id)).rejects.toThrow(
            "A Volume of this App is moving to another Server",
        );
    });

    it("refuses a target without room for the Volume, and another Organization's Volume", async () => {
        const setupped = await setup();
        await serverStorageService.recordReport(setupped.target.id, report(GIB / 2));
        await expect(
            volumeMoveService.start(setupped.organizationId, setupped.volume.id, setupped.target.id),
        ).rejects.toThrow(/has room for .* more of Volumes/);
        await expect(volumeMoveService.start("elsewhere", setupped.volume.id, setupped.target.id)).rejects.toThrow(
            "Volume not found.",
        );
        const options = await volumeMoveService.optionsFor(setupped.organizationId, setupped.volume.id);
        expect(options).toMatchObject({
            serverName: "fake-server-1",
            refusal: null,
            apps: [{ id: setupped.app.id, name: "shop" }],
            targets: [{ id: setupped.target.id, refusal: expect.stringMatching(/has room for/) }],
        });
        expect(await db().volumeMove.count()).toBe(0);
    });

    it("refuses a target whose free space the Volume's files would fill, before the Apps stop", async () => {
        const { source, target, organizationId, volume, computeId } = await setup();
        const used = (allocatedBytes: number) => ({
            ...report(100 * GIB),
            volumes: [{ id: volume.handle, sizeBytes: GIB, allocatedBytes, snapshots: 0, mounted: true }],
        });
        await serverStorageService.recordReport(source.id, used(GIB / 2));
        // Its images leave room for the Volume, but restore points and other files fill the filesystem.
        const full = report(100 * GIB);
        if (full.filesystem) full.filesystem.freeBytes = 10 * GIB + GIB / 8;
        await serverStorageService.recordReport(target.id, full);
        const words =
            /^fake-server-2 has 128 MB of Volume space to spare, with a tenth kept free, and the files of this move take 512 MB\./;

        await expect(volumeMoveService.start(organizationId, volume.id, target.id)).rejects.toThrow(words);
        expect(await volumeMoveService.optionsFor(organizationId, volume.id)).toMatchObject({
            targets: [{ id: target.id, refusal: expect.stringMatching(words) }],
        });
        expect(mocks.stopAll).not.toHaveBeenCalled();
        expect(await db().volumeMove.count()).toBe(0);

        // What the Volume holds counts, not its size.
        await serverStorageService.recordReport(source.id, used(GIB / 16));
        await volumeMoveService.start(organizationId, volume.id, target.id);
        expect(await db().volumeMove.count({ where: { computeId } })).toBe(1);
        // The next move to it counts what this one will write.
        expect((await volumeService.sparesOn(db(), [target.id])).get(target.id)).toBe(GIB / 16);
    });

    it("stops the Apps first, goes on after a restart of the control plane, and fails back if they never stop", async () => {
        const setupped = await setup();
        const { app, source, volume, organizationId, target } = setupped;
        await db().replica.create({
            data: {
                id: "replica-1",
                appId: app.id,
                environmentId: app.environmentId,
                serverId: source.id,
                phase: "RUNNING",
            },
        });
        await volumeMoveService.start(organizationId, volume.id, target.id);
        expect(mocks.stopAll).toHaveBeenCalledWith(app.id);
        // A restart of the control plane: the next tick finds the move where it was, and stops the App again.
        await volumeMoveService.reconcileOpen();
        expect((await state(volume.id)).move.phase).toBe("STOPPING");
        expect(mocks.stopAll).toHaveBeenCalledTimes(2);
        // Nothing is copied while the App runs.
        await agentWorkService.deliver(source.id);
        expect(source.operations("volumes.copy")).toEqual([]);

        await db().volumeMove.updateMany({ data: { createdAt: new Date(Date.now() - 6 * 60_000) } });
        await volumeMoveService.reconcileOpen();

        const now = await expectOnSource(setupped, /did not stop within 5 minutes/);
        expect(now.deletions).toEqual([]);
        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeMove", expect.any(Date));
    });

    it("starts the Apps again once the source's Agent is back, when it was away as the move failed", async () => {
        const setupped = await setup();
        const { source } = setupped;
        await startCopying(setupped);
        await delivered(source, "send");
        const receive = await delivered(setupped.target, "receive");
        // The sending Agent is killed: its session closes, and the receiver's copy ends early.
        const closed = await db().agentSession.updateMany({
            where: { serverId: source.id, closedAt: null },
            data: { closedAt: new Date() },
        });
        expect(closed.count).toBeGreaterThan(0);

        await ended(setupped.target, receive, { error: "the archive ended early" });
        await volumeMoveService.reconcileOpen();

        const failed = await state(setupped.volume.id);
        expect(failed.move).toMatchObject({ phase: "FAILED", appsStartedAt: null });
        expect(mocks.redeploy).not.toHaveBeenCalled();

        await db().agentSession.updateMany({ where: { serverId: source.id }, data: { closedAt: null } });
        await volumeMoveService.reconcileOpen();

        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([setupped.app.id], "VolumeMove", expect.any(Date));
        expect((await state(setupped.volume.id)).move.appsStartedAt).toBeInstanceOf(Date);
    });

    it("starts the Apps again only once the removal that moved their Volume ended, since a leaving Server takes none", async () => {
        const setupped = await setup();
        const { source, target, app, volume } = setupped;
        await startCopying(setupped);
        const receive = await delivered(target, "receive");
        // Connected throughout, as a Server being removed is.
        await db().computeNode.update({ where: { id: source.id }, data: { status: "DECOMMISSIONING" } });

        await ended(target, receive, { error: "the archive ended early" });
        await volumeMoveService.reconcileOpen();

        expect((await state(volume.id)).move).toMatchObject({ phase: "FAILED", appsStartedAt: null });
        expect(mocks.redeploy).not.toHaveBeenCalled();

        // The failed move stops the removal.
        await db().computeNode.update({ where: { id: source.id }, data: { status: "ACTIVE" } });
        await volumeMoveService.reconcileOpen();

        expect(mocks.redeploy).toHaveBeenCalledExactlyOnceWith([app.id], "VolumeMove", expect.any(Date));
        expect((await state(volume.id)).move.appsStartedAt).toBeInstanceOf(Date);
    });

    it("fails back to the source when the receiving Agent restarts during the copy", async () => {
        const setupped = await setup();
        await startCopying(setupped);
        const send = await delivered(setupped.source, "send");
        const receive = await delivered(setupped.target, "receive");

        await ended(setupped.target, receive, { error: "interrupted" });

        await expectOnSource(
            setupped,
            /^The copy failed, so the Volume stays where it was\. Move it again\.\ninterrupted$/,
        );
        // The sender's late success changes nothing, and no copy is sent again.
        await ended(setupped.source, send, SENT);
        expect((await state(setupped.volume.id)).volume.serverId).toBe(setupped.source.id);
        expect(
            (await volumeService.workFor(setupped.target.id)).map(({ kind, payload }) => [kind, payload.volume]),
        ).toEqual([["volume.delete", (await state(setupped.volume.id)).move.copies[0]?.targetHandle]]);
        await agentWorkService.deliver(setupped.source.id);
        expect(setupped.source.operations("volumes.copy")).toHaveLength(1);
    });

    it("fails back to the source when the sending Agent fails", async () => {
        const setupped = await setup();
        await startCopying(setupped);
        const send = await delivered(setupped.source, "send");
        await ended(setupped.source, send, { error: "The Volume is in use, so it cannot be copied now." });
        await expectOnSource(setupped, /in use/);
    });

    it("fails back to the source when the manifests differ", async () => {
        const setupped = await setup();
        await startCopying(setupped);
        await ended(setupped.target, await delivered(setupped.target, "receive"), OTHER);
        await ended(setupped.source, await delivered(setupped.source, "send"), SENT);
        await expectOnSource(setupped, /files differ/);
    });

    it("fails back to the source when the target Server is lost", async () => {
        const setupped = await setup();
        await startCopying(setupped);
        await db().computeNode.update({ where: { id: setupped.target.id }, data: { lostAt: new Date() } });
        await volumeMoveService.reconcileOpen();
        await expectOnSource(setupped, /was moving to stopped responding/);
    });

    it("fails back to the source when the source Server is lost, and starts the Apps there once it is back", async () => {
        const setupped = await setup();
        await startCopying(setupped);
        await db().computeNode.update({ where: { id: setupped.source.id }, data: { lostAt: new Date() } });
        await volumeMoveService.reconcileOpen();
        // The Apps run only where their Volume is.
        expect((await state(setupped.volume.id)).move).toMatchObject({ phase: "FAILED", appsStartedAt: null });
        expect(mocks.redeploy).not.toHaveBeenCalled();

        await db().computeNode.update({ where: { id: setupped.source.id }, data: { lostAt: null } });
        await volumeMoveService.reconcileOpen();
        await expectOnSource(setupped, /The Server the Volume is on stopped responding/);
    });

    it("fails back to the source when the copy outlasts its day", async () => {
        const setupped = await setup();
        await startCopying(setupped);
        await db().volumeMove.updateMany({ data: { copyStartedAt: new Date(Date.now() - 25 * 3_600_000) } });
        await volumeMoveService.reconcileOpen();
        await expectOnSource(setupped, /within 24 hours/);
    });

    it("moves nothing on while its Compute is held after a restore of the control plane, and goes on once released", async () => {
        const setupped = await setup();
        await volumeMoveService.start(setupped.organizationId, setupped.volume.id, setupped.target.id);
        await db().compute.update({ where: { id: setupped.computeId }, data: { restoreHeldSince: new Date() } });

        await volumeMoveService.reconcileOpen();
        expect((await state(setupped.volume.id)).move.phase).toBe("STOPPING");
        // Even a lost Server ends nothing while held: the Agents' state is not known yet.
        await db().computeNode.update({ where: { id: setupped.target.id }, data: { lostAt: new Date() } });
        await volumeMoveService.reconcileOpen();
        expect((await state(setupped.volume.id)).move.phase).toBe("STOPPING");

        await db().computeNode.update({ where: { id: setupped.target.id }, data: { lostAt: null } });
        await db().compute.update({ where: { id: setupped.computeId }, data: { restoreHeldSince: null } });
        await volumeMoveService.reconcileOpen();
        expect((await state(setupped.volume.id)).move.phase).toBe("COPYING");
    });

    it("swaps after a restart of the control plane between the copies' results and the swap", async () => {
        const setupped = await setup();
        const move = await startCopying(setupped);
        // Both results were recorded, then the process stopped before it swapped.
        await db().volumeMoveCopy.updateMany({ data: { sentManifest: SENT, receivedManifest: SENT } });
        expect((await state(setupped.volume.id)).volume.serverId).toBe(setupped.source.id);

        await volumeMoveService.reconcileOpen();

        const now = await state(setupped.volume.id);
        expect(now.move.phase).toBe("MOVED");
        expect(now.volume).toMatchObject({ serverId: setupped.target.id, handle: move.copies[0]?.targetHandle });
        expect(now.deletions.map(({ serverId, handle }) => [serverId, handle])).toEqual([
            [setupped.source.id, setupped.volume.handle],
        ]);
    });

    it("starts the Apps after a restart of the control plane between the swap and their start, once", async () => {
        const setupped = await setup();
        await startCopying(setupped);
        await db().volumeMoveCopy.updateMany({ data: { sentManifest: SENT, receivedManifest: SENT } });
        // The swap committed, then the process stopped before it started the Apps.
        mocks.redeploy.mockRejectedValueOnce(new Error("The process stopped."));
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await volumeMoveService.reconcileOpen();
        const swapped = await state(setupped.volume.id);
        expect(swapped.move).toMatchObject({ phase: "MOVED", appsStartedAt: null });

        await volumeMoveService.reconcileOpen();
        await volumeMoveService.reconcileOpen();

        const now = await state(setupped.volume.id);
        expect(now.move.appsStartedAt).toBeInstanceOf(Date);
        expect(mocks.redeploy).toHaveBeenCalledTimes(2);
        expect(now.volume.serverId).toBe(setupped.target.id);
    });
});

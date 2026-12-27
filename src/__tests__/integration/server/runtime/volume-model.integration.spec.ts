import type { AppVolume } from "@prisma/client";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import serverStorageService from "@/server/compute/server-storage.service";
import placementService from "@/server/runtime/placement.service";
import { place } from "@/server/runtime/placement.utils";
import volumeService from "@/server/runtime/volume.service";
import { type StorageReport, volumeFailureDetail } from "@/server/runtime/volume.utils";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** A storage report of a volume filesystem of this size, with these images and orphans. */
function report(
    sizeBytes: number,
    volumes: { id: string; sizeBytes: number }[] = [],
    orphans: { id: string; sizeBytes: number }[] = [],
): StorageReport {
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
        volumes: volumes.map((volume) => ({
            ...volume,
            allocatedBytes: volume.sizeBytes,
            snapshots: 0,
            mounted: false,
        })),
        orphans,
    } as StorageReport;
}

describe("the volume model", () => {
    const context = createPrismaTestContext("volume-model");
    const db = () => context.getDataAccess().client;

    /** A Compute with Servers of 4 CPUs and 4 GB each, connected, with volume filesystems of these sizes. */
    async function compute(servers: Record<string, number>) {
        const { compute, organization } = await createTestOrganizationAndCompute("volume-model");
        const ids: Record<string, string> = {};
        for (const [name, volumeBytes] of Object.entries(servers)) {
            const server = await db().computeNode.create({
                data: {
                    computeId: compute.id,
                    name,
                    status: "ACTIVE",
                    identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                    sealingPublicKey: `age1${crypto.randomUUID()}`,
                    roles: ["general", "database"],
                    cpuMillis: 4000,
                    memoryBytes: BigInt(4 * GIB),
                    storageReport: report(volumeBytes),
                },
            });
            ids[name] = server.id;
            await db().agentSession.create({
                data: {
                    id: crypto.randomUUID(),
                    serverId: server.id,
                    gatewayInstance: "gateway-1",
                    gatewayUrl: "http://127.0.0.1:1",
                    protocol: 1,
                    capabilities: ["workloads", "proxy", "volume.images"],
                    agentVersion: "0.9.0",
                    connectedAt: new Date(),
                    renewedAt: new Date(),
                },
            });
        }
        const { environment, project } = await createTestProjectAndEnvironment(
            "volume-model",
            organization.id,
            compute.id,
        );
        return { computeId: compute.id, organizationId: organization.id, environment, project, ids };
    }

    /** Places one Replica of the App as a rollout does: its new Volumes get the Server it lands on. */
    const placeOne = (computeId: string, appId: string, environmentId: string) =>
        placementService.withPlacement(computeId, async (transaction, state) => {
            const placement = place(
                await placementService.requestFor(transaction, appId, state),
                state.servers,
                state.replicas,
            );
            if ("refused" in placement) return placement;
            await transaction.replica.create({
                data: {
                    id: `r-${crypto.randomUUID().slice(0, 8)}`,
                    appId,
                    environmentId,
                    serverId: placement.serverId,
                },
            });
            await volumeService.assign(transaction, appId, placement.serverId);
            return placement;
        });

    /** An App with one Volume of this many MB. */
    async function appWithVolume(
        setup: Pick<Awaited<ReturnType<typeof compute>>, "environment" | "project">,
        size: number,
    ) {
        return db().app.create({
            data: {
                name: `app-${crypto.randomUUID().slice(0, 6)}`,
                projectId: setup.project.id,
                environmentId: setup.environment.id,
                memoryReservation: 100,
                appVolumes: { create: { containerMountPath: "/data", size } },
            },
            include: { appVolumes: true },
        });
    }

    it("places a new Volume on a Server with room, makes its image there, and mounts it once made", async () => {
        const { computeId, environment, ids, project } = await compute({ small: 1 * GIB, large: 20 * GIB });
        const { large } = ids as { large: string };
        const app = await appWithVolume({ environment, project }, 5 * 1024);
        const [{ id, handle }] = app.appVolumes as [AppVolume];

        expect(await placeOne(computeId, app.id, environment.id)).toMatchObject({ serverId: large });

        const stored = () => db().appVolume.findUniqueOrThrow({ where: { id } });
        expect(await stored()).toMatchObject({ serverId: large, state: "CREATING", imageSize: 5 * 1024 });
        expect(await volumeService.mountableOn(large)).not.toContain(handle);
        const work = await volumeService.workFor(large);
        const create = {
            kind: "volume.create" as const,
            source: `create:${handle}`,
            payload: { volume: handle, sizeBytes: 5 * GIB },
        };
        expect(work).toEqual([create]);

        await volumeService.recordResult(large, create, { state: "SUCCEEDED", error: null });

        expect((await stored()).state).toBe("READY");
        expect(await volumeService.mountableOn(large)).toContain(handle);
        expect(await volumeService.workFor(large)).toEqual([]);
        // A second Replica runs where the Volume is.
        expect(await placeOne(computeId, app.id, environment.id)).toMatchObject({ serverId: large });
    });

    it("measures an App's Volumes from their Server's last report, an attached one as its original", async () => {
        const setup = await compute({ server: 20 * GIB });
        const server = setup.ids.server as string;
        const owner = await appWithVolume(setup, 1024);
        const [original] = owner.appVolumes as [AppVolume];
        await db().appVolume.update({ where: { id: original.id }, data: { serverId: server, state: "READY" } });
        // A second Volume of the App not made yet: its Server's report does not list it.
        await db().appVolume.create({ data: { appId: owner.id, containerMountPath: "/cache", size: 512 } });
        const reader = await appWithVolume(setup, 512);
        await db().appVolume.create({
            data: { appId: reader.id, containerMountPath: "/shared", size: 1024, sharedVolumeId: original.id },
        });
        await db().computeNode.update({
            where: { id: server },
            data: { storageReport: report(20 * GIB, [{ id: original.handle, sizeBytes: 300 * MIB }]) },
        });

        expect(await volumeService.usageOfApp(owner.id)).toEqual([{ volumeId: original.id, usedBytes: 300 * MIB }]);
        // The reader's own Volume is not made; the one it attaches is measured as the original it mounts.
        expect(await volumeService.usageOfApp(reader.id)).toEqual([{ volumeId: original.id, usedBytes: 300 * MIB }]);
        // While a Replica mounts it, what its filesystem uses counts, as the App's usage shows it.
        const filesystemUsed = new Map([[original.handle, 480 * MIB]]);
        expect(await volumeService.usageOfApp(owner.id, filesystemUsed)).toEqual([
            { volumeId: original.id, usedBytes: 480 * MIB },
        ]);
        expect(await volumeService.usageOfApp(reader.id, filesystemUsed)).toEqual([
            { volumeId: original.id, usedBytes: 480 * MIB },
        ]);
    });

    it("refuses a Replica whose new Volumes fit on no Server", async () => {
        const setup = await compute({ small: 1 * GIB });
        const app = await appWithVolume(setup, 2 * 1024);

        expect(await placeOne(setup.computeId, app.id, setup.environment.id)).toMatchObject({
            refused: { reasons: { VOLUME_ROOM: 1 } },
        });
        expect((await db().appVolume.findFirstOrThrow({ where: { appId: app.id } })).state).toBe("PENDING");
    });

    it("refuses a size that would overcommit the Volume's Server, and grows a smaller one while its App runs", async () => {
        const setup = await compute({ only: 4 * GIB });
        const app = await appWithVolume(setup, 1024);
        const only = setup.ids.only as string;
        await placeOne(setup.computeId, app.id, setup.environment.id);
        const volume = await db().appVolume.findFirstOrThrow({ where: { appId: app.id } });
        await volumeService.recordResult(
            only,
            { kind: "volume.create", payload: { volume: volume.handle } },
            { state: "SUCCEEDED", error: null },
        );

        await expect(volumeService.assertRoom(db(), app.id, { size: 8 * 1024 }, volume)).rejects.toThrow(
            "only has room for 3 GB more of Volumes, and this needs 7 GB. Choose a smaller size, move a Volume to another Server, or delete Volumes there.",
        );
        await expect(volumeService.assertRoom(db(), app.id, { size: 3 * 1024 }, volume)).resolves.toBeUndefined();

        await db().appVolume.update({ where: { id: volume.id }, data: { size: 3 * 1024 } });
        await volumeService.applySizes(app.id);
        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).state).toBe("RESIZING");
        const [resize] = await volumeService.workFor(only);
        expect(resize).toEqual({
            kind: "volume.resize",
            source: `resize:${volume.handle}:${3 * 1024}`,
            payload: { volume: volume.handle, sizeBytes: 3 * GIB },
        });
        expect(await volumeService.mountableOn(only)).toContain(volume.handle);

        await volumeService.recordResult(only, resize as NonNullable<typeof resize>, {
            state: "SUCCEEDED",
            error: null,
        });

        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            state: "READY",
            imageSize: 3 * 1024,
        });
        expect(await volumeService.roomOn(db(), only)).toBe(1 * GIB);
    });

    it("tells an Agent what each Volume may grow to, and keeps the size one grew to", async () => {
        const setup = await compute({ only: 40 * GIB });
        const app = await appWithVolume(setup, 2 * 1024);
        const only = setup.ids.only as string;
        await placeOne(setup.computeId, app.id, setup.environment.id);
        const { handle, id } = await db().appVolume.findFirstOrThrow({ where: { appId: app.id } });
        const made = { kind: "volume.create", payload: { volume: handle } };
        await volumeService.recordResult(only, made, { state: "SUCCEEDED", error: null });
        const limits = () => volumeService.growthLimitsOn(only);
        expect(await limits()).toEqual([]);
        await db().computeNode.update({ where: { id: only }, data: { capabilities: ["volume.growth"] } });
        expect(await limits()).toEqual([{ volume: handle, maxBytes: 100 * GIB }]);

        const grown = report(40 * GIB, [{ id: handle, sizeBytes: 3 * GIB }]);
        await serverStorageService.recordReport(only, grown);
        await serverStorageService.recordReport(only, grown);
        expect(await db().appVolume.findUniqueOrThrow({ where: { id } })).toMatchObject({
            size: 2 * 1024,
            imageSize: 3 * 1024,
        });
        expect(await db().appEvent.findMany({ where: { appId: app.id, reason: "VOLUME_GREW" } })).toMatchObject([
            { message: "The Volume at /data was nearly full, so it grew from 2 GB to 3 GB." },
        ]);
        expect(await volumeService.roomOn(db(), only)).toBe(37 * GIB);

        await db().appVolume.update({ where: { id }, data: { maxSize: 3 * 1024 } });
        expect(await limits()).toEqual([]);
    });

    it("keeps a deleted Volume's image until its Server deletes it, also when its App goes, but not its room", async () => {
        const setup = await compute({ only: 4 * GIB });
        const app = await appWithVolume(setup, 100);
        const only = setup.ids.only as string;
        await placeOne(setup.computeId, app.id, setup.environment.id);
        const volume = await db().appVolume.findFirstOrThrow({ where: { appId: app.id } });

        await db().app.delete({ where: { id: app.id } });

        // A 100 MB Volume still takes the Agent's 300 MiB smallest image.
        expect(await db().volumeDeletion.findMany()).toEqual([
            expect.objectContaining({ handle: volume.handle, serverId: only, sizeBytes: BigInt(300 * MIB) }),
        ]);
        expect(await volumeService.roomOn(db(), only)).toBe(4 * GIB);
        const [deletion] = await volumeService.workFor(only);
        expect(deletion).toEqual({
            kind: "volume.delete",
            source: `delete:${volume.handle}`,
            payload: { volume: volume.handle },
        });

        await volumeService.recordResult(only, deletion as NonNullable<typeof deletion>, {
            state: "SUCCEEDED",
            error: null,
        });

        expect(await db().volumeDeletion.count()).toBe(0);
        expect(await volumeService.roomOn(db(), only)).toBe(4 * GIB);
    });

    it("makes a new Volume whose room a queued deletion frees only once its Server deleted that image", async () => {
        const setup = await compute({ only: 4 * GIB });
        const only = setup.ids.only as string;
        const gone = await appWithVolume(setup, 3 * 1024);
        await placeOne(setup.computeId, gone.id, setup.environment.id);
        const old = await db().appVolume.findFirstOrThrow({ where: { appId: gone.id } });
        await db().appVolume.update({ where: { id: old.id }, data: { state: "READY" } });
        await db().app.delete({ where: { id: gone.id } });
        const app = await appWithVolume(setup, 3 * 1024);

        expect(await placeOne(setup.computeId, app.id, setup.environment.id)).toMatchObject({ serverId: only });

        // The Agent counts the old image until it is deleted, so a create sent first would not fit.
        const volume = await db().appVolume.findFirstOrThrow({ where: { appId: app.id } });
        expect(await volumeService.workFor(only)).toEqual([
            { kind: "volume.delete", source: `delete:${old.handle}`, payload: { volume: old.handle } },
        ]);
        await volumeService.recordResult(
            only,
            { kind: "volume.delete", payload: { volume: old.handle } },
            { state: "SUCCEEDED", error: null },
        );
        expect(await volumeService.workFor(only)).toEqual([
            {
                kind: "volume.create",
                source: `create:${volume.handle}`,
                payload: { volume: volume.handle, sizeBytes: 3 * GIB },
            },
        ]);
    });

    it("makes a Volume its Server refused for room again once the images queued there are gone, a kept one early", async () => {
        const setup = await compute({ only: 8 * GIB });
        const only = setup.ids.only as string;
        // A moved Volume's old image, kept a day.
        await db().volumeDeletion.create({
            data: {
                handle: "moved-away",
                serverId: only,
                sizeBytes: BigInt(3 * GIB),
                notBefore: new Date(Date.now() + 24 * 3_600_000),
            },
        });
        const app = await appWithVolume(setup, 3 * 1024);
        await placeOne(setup.computeId, app.id, setup.environment.id);
        const volume = await db().appVolume.findFirstOrThrow({ where: { appId: app.id } });
        const create = {
            kind: "volume.create",
            source: `create:${volume.handle}`,
            payload: { volume: volume.handle, sizeBytes: 3 * GIB },
        };
        const deletion = { kind: "volume.delete", source: "delete:moved-away", payload: { volume: "moved-away" } };
        expect(await volumeService.workFor(only)).toEqual([create]);
        const refusal = "a Volume of 3 GB does not fit: the Volumes on this Server already take 6 GB of its 8 GB";

        await volumeService.recordResult(only, create, { state: "FAILED", error: refusal });

        expect((await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).state).toBe("CREATING");
        expect(await volumeService.waitOf(app.id)).toEqual({
            detail: "Server only is still deleting Volumes to make room for the App's Volume at /data.",
            terminal: false,
        });
        expect(await volumeService.workFor(only)).toEqual([deletion]);

        await volumeService.recordResult(only, deletion, { state: "SUCCEEDED", error: null });

        expect(await volumeService.workFor(only)).toEqual([create]);
        await volumeService.recordResult(only, create, { state: "FAILED", error: refusal });
        expect(await db().appVolume.findUniqueOrThrow({ where: { id: volume.id } })).toMatchObject({
            state: "FAILED",
            stateError: volumeFailureDetail("make", refusal),
        });
        expect(await volumeService.waitOf(app.id)).toMatchObject({ terminal: true });
    });

    it("says why an App's Volume is not made: its Server deletes images first, is not connected, or refused it", async () => {
        const setup = await compute({ only: 4 * GIB });
        const only = setup.ids.only as string;
        const gone = await appWithVolume(setup, 3 * 1024);
        await placeOne(setup.computeId, gone.id, setup.environment.id);
        await db().app.delete({ where: { id: gone.id } });
        const app = await appWithVolume(setup, 3 * 1024);
        expect(await volumeService.waitOf(app.id)).toBeUndefined();
        await placeOne(setup.computeId, app.id, setup.environment.id);

        expect(await volumeService.waitOf(app.id)).toEqual({
            detail: "Server only is still deleting Volumes to make room for the App's Volume at /data.",
            terminal: false,
        });
        await db().volumeDeletion.deleteMany();
        expect(await volumeService.waitOf(app.id)).toEqual({
            detail: "Server only has not made the App's Volume at /data yet.",
            terminal: false,
        });
        await db().agentSession.updateMany({ where: { serverId: only }, data: { closedAt: new Date() } });
        expect(await volumeService.waitOf(app.id)).toEqual({
            detail: "Server only can't be reached, so it has not made the App's Volume at /data. Check the Server.",
            terminal: false,
        });
        const volume = await db().appVolume.findFirstOrThrow({ where: { appId: app.id } });
        await volumeService.recordResult(
            only,
            { kind: "volume.create", payload: { volume: volume.handle } },
            {
                state: "FAILED",
                error: "3221225472 bytes does not fit: the volumes already take 3221225472 of 4294967296",
            },
        );
        expect(await volumeService.waitOf(app.id)).toEqual({
            detail: "Server only has no room for the App's Volume at /data. Move a Volume to another Server, delete Volumes there, or choose a smaller size, then deploy again.\n3221225472 bytes does not fit: the volumes already take 3221225472 of 4294967296",
            terminal: true,
        });
    });

    it("quarantines an image Fastploy does not know, keeps it, and raises Volume at risk", async () => {
        const setup = await compute({ only: 4 * GIB });
        const only = setup.ids.only as string;

        await serverStorageService.recordReport(only, report(4 * GIB, [{ id: "restored-data", sizeBytes: GIB }]));

        expect(await volumeService.workFor(only)).toEqual([
            {
                kind: "volume.quarantine",
                source: "quarantine:restored-data",
                payload: { volume: "restored-data" },
            },
        ]);
        expect(await volumeService.roomOn(db(), only)).toBe(3 * GIB);

        await serverStorageService.recordReport(only, report(4 * GIB, [], [{ id: "restored-data", sizeBytes: GIB }]));
        await alertDetectionService.checkVolumeHealth();

        expect(await volumeService.workFor(only)).toEqual([]);
        expect(await volumeService.roomOn(db(), only)).toBe(3 * GIB);
        const alerts = await db().alert.findMany({ where: { kind: "VOLUME_UNHEALTHY", resolvedAt: null } });
        expect(alerts).toHaveLength(1);
        expect(alerts[0]?.detail).toContain("This Server keeps a Volume image Fastploy does not know (restored-data)");

        await serverStorageService.recordReport(only, report(4 * GIB));
        await alertDetectionService.checkVolumeHealth();

        expect(await db().alert.count({ where: { kind: "VOLUME_UNHEALTHY", resolvedAt: null } })).toBe(0);
    });
});

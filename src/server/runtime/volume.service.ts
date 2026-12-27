import type { Prisma } from "@prisma/client";
import type { AgentRuntimeSpec } from "@/shared/agent-protocol/v1/runtime";
import { formatMegabytes } from "@/shared/format/number";
import type { AppVolumeMonitoringUsageModel } from "@/shared/model/app-volume-monitoring-usage.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { databaseNow } from "../utils/database-now.utils";
import { NO_VOLUME_SERVER } from "./placement.utils";
import {
    deletionFree,
    deletionWaitWords,
    type HeldImages,
    imageBytes,
    NO_ROOM,
    noRoomWords,
    RESTORE_RESERVE,
    refusedForRoom,
    refusedInUse,
    restoredMegabytes,
    SNAPSHOT_RESERVE,
    type StorageReport,
    spareRoom,
    unknownImages,
    volumeFailureDetail,
    volumeRoom,
    volumeWaitWords,
} from "./volume.utils";
import { OPEN_MOVE } from "./volume-move.utils";
import type { VolumeLimit } from "./workload-plan.utils";

type Client = Prisma.TransactionClient | typeof dataAccess.client;

const MIB = 1024 * 1024;
const MADE = ["READY", "RESIZING"];
/** A restore into a running database that waits for its Volume to be this large. */
const GROWING = { status: "RUNNING", volumePhase: null, taskId: null, imageSize: { not: null } } as const;

export type VolumeWork =
    | { kind: "volume.create"; source: string; payload: { volume: string; sizeBytes: number } }
    | { kind: "volume.resize"; source: string; payload: { volume: string; sizeBytes: number } }
    | { kind: "volume.delete"; source: string; payload: { volume: string } }
    | { kind: "volume.quarantine"; source: string; payload: { volume: string } };

/** An image that may wait for room: what its flow says of it, and how it says it, while it still says `from`. */
type WaitingImage = { wait: string | null; keep: (from: string | null, to: string | null) => Promise<unknown> };

type VolumePlacement = {
    /** `NO_VOLUME_SERVER` when that Server is gone, null when none has one yet. */
    serverId: string | null;
    newBytes: number;
    pendingIds: string[];
};

const imageSelect = {
    handle: true,
    maxSize: true,
    sharedVolumeId: true,
    server: { select: { storageReport: true } },
} as const;

/** What a Volume's filesystem uses, by its handle, while a Replica mounts it (`usageSamplerService.volumeUsed`). */
type FilesystemUsed = ReadonlyMap<string, number>;

/**
 * What a Volume uses of its size: what its filesystem uses when that was measured, as the App's usage shows it, or
 * else what its image takes on its Server.
 */
function imageUsage(
    volume: { handle: string; server: { storageReport: unknown } | null },
    filesystemUsed: FilesystemUsed = new Map(),
) {
    const report = volume.server?.storageReport as StorageReport | null | undefined;
    const image = report?.volumes.find(({ id }) => id === volume.handle);
    return (
        image && {
            usedBytes: filesystemUsed.get(volume.handle) ?? image.allocatedBytes,
            capacityBytes: image.sizeBytes,
        }
    );
}

/**
 * One refused as in use goes as a new item once it is free, rather than after the wait between retries of
 * agent-work.service.ts.
 */
const deletionSource = (handle: string, inUseAt: Date | null) =>
    inUseAt ? `delete:${handle}:${inUseAt.getTime()}` : `delete:${handle}`;

/** The larger size it is about to grow to counts. */
const heldBytes = ({ size, imageSize }: { size: number; imageSize: number | null }) =>
    imageBytes(Math.max(size, imageSize ?? 0));

/** Whether a Server's Agent counts a Volume and the copy that takes its place once. */
export const countsCopyOnce = ({ capabilities }: { capabilities: string[] }) =>
    capabilities.includes("volume.cloneReplaces");

/**
 * An image Fastploy does not know is quarantined, never deleted. A Volume attached from another App (`sharedVolumeId`)
 * has no image of its own.
 */
class VolumeService {
    async roomOn(client: Client, serverId: string): Promise<number | null> {
        const rooms = await this.roomsOn(client, [serverId]);
        return rooms.get(serverId) ?? null;
    }

    async roomsOn(client: Client, serverIds: string[]): Promise<Map<string, number | null>> {
        const [servers, volumes, deletions, replacements, returned, growths] = await Promise.all([
            client.computeNode.findMany({
                where: { id: { in: serverIds } },
                select: { id: true, storageReport: true },
            }),
            client.appVolume.findMany({
                where: { serverId: { in: serverIds } },
                select: { serverId: true, handle: true, size: true, imageSize: true },
            }),
            client.volumeDeletion.findMany({
                where: { serverId: { in: serverIds } },
                select: { serverId: true, handle: true, sizeBytes: true },
            }),
            this.replacementsOn(client, serverIds),
            // A copy kept apart after a restore elsewhere takes its room until it is deleted.
            client.returnedVolume.findMany({
                where: { serverId: { in: serverIds } },
                select: { serverId: true, handle: true, sizeBytes: true },
            }),
            this.growthsOn(client, serverIds),
        ]);
        const held = (serverId: string): HeldImages => [
            ...growths
                .filter(({ volume }) => volume.serverId === serverId)
                .map(({ volume, imageSize }) => ({
                    handle: volume.handle,
                    bytes: imageBytes(imageSize) - heldBytes(volume),
                })),
            ...replacements.filter((replacement) => replacement.serverId === serverId),
            ...volumes
                .filter((volume) => volume.serverId === serverId)
                .map((volume) => ({ handle: volume.handle, bytes: heldBytes(volume) })),
            ...returned
                .filter((copy) => copy.serverId === serverId)
                .map(({ handle, sizeBytes }) => ({ handle, bytes: Number(sizeBytes) })),
            // Queued for deletion, it takes no room: workFor deletes a moved Volume's kept copy early once it is needed.
            ...deletions
                .filter((deletion) => deletion.serverId === serverId)
                .map(({ handle }) => ({ handle, bytes: 0 })),
        ];
        return new Map(
            servers.map(({ id, storageReport }) => [id, volumeRoom(storageReport as StorageReport | null, held(id))]),
        );
    }

    /** The room of each Server for a Test restore's image, and what the Test restores there give back once they end. */
    async testRoomsOn(client: Client, serverIds: string[]) {
        const [rooms, servers, tests, deletions] = await Promise.all([
            this.roomsOn(client, serverIds),
            client.computeNode.findMany({
                where: { id: { in: serverIds } },
                select: { id: true, name: true, storageReport: true },
            }),
            this.testImagesOn(client, serverIds),
            this.leavingOn(client, serverIds),
        ]);
        return new Map(
            servers.map(({ id, name, storageReport }) => {
                const filling = tests.filter(({ serverId }) => serverId === id);
                const spare = spareRoom(storageReport as StorageReport | null, {
                    reserve: SNAPSHOT_RESERVE,
                    leaving: new Set(deletions.filter(({ serverId }) => serverId === id).map(({ handle }) => handle)),
                    filling,
                });
                return [
                    id,
                    {
                        id,
                        name,
                        roomBytes: Math.max(Math.min(rooms.get(id) ?? 0, spare ?? 0), 0),
                        testingBytes: filling.reduce((sum, { bytes }) => sum + bytes, 0),
                    },
                ];
            }),
        );
    }

    /**
     * What each Server can still be filled with by a restore or a Volume move: the room of `roomsOn` is what its images
     * are promised, and says nothing of what its restore points and its other files take.
     */
    async sparesOn(
        client: Client,
        serverIds: string[],
        reserve = RESTORE_RESERVE,
    ): Promise<Map<string, number | null>> {
        const [servers, tests, moves, deletions] = await Promise.all([
            client.computeNode.findMany({
                where: { id: { in: serverIds } },
                select: { id: true, storageReport: true },
            }),
            this.testImagesOn(client, serverIds),
            this.movingTo(client, serverIds),
            this.leavingOn(client, serverIds),
        ]);
        return new Map(
            servers.map(({ id, storageReport }) => [
                id,
                spareRoom(storageReport as StorageReport | null, {
                    reserve,
                    leaving: new Set(deletions.filter(({ serverId }) => serverId === id).map(({ handle }) => handle)),
                    filling: [...tests, ...moves].filter(({ serverId }) => serverId === id),
                }),
            ]),
        );
    }

    /** The copies of the open moves to these Servers, each as large as the files it copies. */
    private async movingTo(client: Client, serverIds: string[]) {
        const copies = await client.volumeMoveCopy.findMany({
            where: { move: { phase: { in: OPEN_MOVE }, targetServerId: { in: serverIds } } },
            select: {
                targetHandle: true,
                sourceHandle: true,
                sizeBytes: true,
                move: { select: { sourceServerId: true, targetServerId: true } },
            },
        });
        const written = await this.allocatedOn(
            client,
            copies.map(({ move }) => move.sourceServerId),
        );
        return copies.map(({ targetHandle, sourceHandle, sizeBytes, move }) => ({
            serverId: move.targetServerId,
            handle: targetHandle,
            bytes: written.get(sourceHandle) ?? Number(sizeBytes),
        }));
    }

    /** What each image on these Servers takes of their volume filesystems, by their last storage reports. */
    async allocatedOn(client: Client, serverIds: string[]): Promise<Map<string, number>> {
        const servers = await client.computeNode.findMany({
            where: { id: { in: serverIds } },
            select: { storageReport: true },
        });
        return new Map(
            servers.flatMap(({ storageReport }) =>
                ((storageReport as StorageReport | null)?.volumes ?? []).map(
                    ({ id, allocatedBytes }) => [id, allocatedBytes] as const,
                ),
            ),
        );
    }

    /**
     * What keeps a restore's new image, or what it writes, from fitting beside the Volume it replaces. Nothing while
     * the Server has not reported its room: its Agent refuses an image that does not fit.
     */
    async restoreShortage(
        client: Client,
        serverId: string,
        needed: { imageBytes: number; writtenBytes: number; reserve: number },
    ) {
        const [room, spares, server] = await Promise.all([
            this.roomOn(client, serverId),
            this.sparesOn(client, [serverId], needed.reserve),
            client.computeNode.findUniqueOrThrow({ where: { id: serverId }, select: { name: true } }),
        ]);
        const spare = spares.get(serverId) ?? null;
        if (room === null || spare === null) return undefined;
        if (room < needed.imageBytes)
            return { server: server.name, roomBytes: Math.max(room, 0), neededBytes: needed.imageBytes };
        if (spare < needed.writtenBytes)
            return { server: server.name, roomBytes: spare, neededBytes: needed.writtenBytes };
        return undefined;
    }

    /**
     * What keeps a copy that takes a Volume's place from being written whole: it shares the Volume's blocks until then,
     * and the room promised to the Volume is its own. Nothing while the Server has not reported its room.
     */
    async rewriteShortage(client: Client, serverId: string, handle: string) {
        const [allocated, spares, server] = await Promise.all([
            this.allocatedOn(client, [serverId]),
            this.sparesOn(client, [serverId], 0),
            client.computeNode.findUniqueOrThrow({ where: { id: serverId }, select: { name: true } }),
        ]);
        const spare = spares.get(serverId) ?? null;
        const neededBytes = allocated.get(handle) ?? 0;
        return spare === null || spare >= neededBytes
            ? undefined
            : { server: server.name, roomBytes: spare, neededBytes };
    }

    /** By its last storage report, whether a Server has less than `share` of its volume filesystem free. */
    async isBelowFree(serverId: string, share: number): Promise<boolean> {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { storageReport: true },
        });
        const filesystem = (server?.storageReport as StorageReport | null | undefined)?.filesystem;
        return !!filesystem && filesystem.freeBytes < filesystem.sizeBytes * share;
    }

    private async testImagesOn(client: Client, serverIds: string[]) {
        const tests = await client.backupVerification.findMany({
            where: { volumeHandle: { not: null }, serverId: { in: serverIds } },
            select: { volumeHandle: true, serverId: true, volumeBytes: true },
        });
        return tests.map(({ volumeHandle, serverId, volumeBytes }) => ({
            serverId: serverId ?? undefined,
            handle: volumeHandle as string,
            bytes: Number(volumeBytes ?? 0),
        }));
    }

    /** The images whose deletion waits for nothing but the Agent. */
    private async leavingOn(client: Client, serverIds: string[]) {
        return client.volumeDeletion.findMany({
            where: {
                serverId: { in: serverIds },
                inUseAt: null,
                OR: [{ notBefore: null }, { notBefore: { lte: new Date() } }],
            },
            select: { serverId: true, handle: true },
        });
    }

    /** The Volume an App's data is on, its largest, with what its image takes on its Server once it reported that. */
    async dataVolumeOf(appId: string) {
        const volume = await dataAccess.client.appVolume.findFirst({
            where: { appId, sharedVolumeId: null },
            orderBy: [{ size: "desc" }, { createdAt: "asc" }],
            select: { ...imageSelect, id: true, serverId: true, containerMountPath: true, size: true, imageSize: true },
        });
        if (!volume) return null;
        return {
            id: volume.id,
            handle: volume.handle,
            serverId: volume.serverId,
            mountPath: volume.containerMountPath,
            imageBytes: heldBytes(volume),
            allocatedBytes: imageUsage(volume)?.usedBytes ?? null,
        };
    }

    /** The Agent never overcommits. A Volume whose App has no Server yet is checked by placement. */
    async assertRoom(
        client: Client,
        appId: string,
        volume: { size?: unknown; sharedVolumeId?: unknown },
        previous?: { size: number; imageSize: number | null; serverId: string | null },
    ) {
        if (volume.sharedVolumeId || typeof volume.size !== "number") return;
        const needed = imageBytes(volume.size) - (previous ? heldBytes(previous) : 0);
        if (needed <= 0) return;
        const serverId = previous ? previous.serverId : (await this.placementOf(client, appId)).serverId;
        if (!serverId) return;
        const room = await this.roomOn(client, serverId);
        if (room === null || needed <= room) return;
        const server = await client.computeNode.findUnique({ where: { id: serverId }, select: { name: true } });
        throw new ServiceException(noRoomWords(server?.name ?? "Its Server", room, needed));
    }

    /** A Volume whose image was made on a Server since removed pins the App nowhere. */
    async placementOf(client: Client, appId: string): Promise<VolumePlacement> {
        const volumes = await this.baseVolumesOf(client, appId);
        const placed = volumes.filter(({ state }) => state !== "PENDING");
        const pending = volumes.filter(({ state }) => state === "PENDING");
        const lost = placed.some(({ serverId }) => !serverId);
        const serverId = lost ? NO_VOLUME_SERVER : (placed.find((volume) => volume.serverId)?.serverId ?? null);
        return {
            serverId,
            newBytes: pending.reduce((sum, volume) => sum + imageBytes(volume.size), 0),
            pendingIds: pending.map(({ id }) => id),
        };
    }

    async assign(tx: Prisma.TransactionClient, appId: string, serverId: string) {
        const { pendingIds } = await this.placementOf(tx, appId);
        if (pendingIds.length === 0) return;
        const volumes = await tx.appVolume.findMany({
            where: { id: { in: pendingIds } },
            select: { id: true, size: true },
        });
        for (const { id, size } of volumes) {
            await tx.appVolume.updateMany({
                where: { id, state: "PENDING" },
                data: { serverId, state: "CREATING", imageSize: size, stateError: null },
            });
        }
        signalNodeWork(serverId);
    }

    /** Makes again each image its Server could not make, and grows again each it could not grow. */
    async prepareDeploy(appId: string) {
        const failed = await dataAccess.client.appVolume.findMany({
            where: { appId, sharedVolumeId: null, serverId: { not: null }, state: "FAILED" },
            select: { id: true, size: true },
        });
        for (const { id, size } of failed)
            await dataAccess.client.appVolume.updateMany({
                where: { id, state: "FAILED" },
                data: { state: "CREATING", stateError: null, imageSize: size },
            });
        await this.applySizes(appId);
    }

    /** Grows the App's Volumes to their saved sizes while its Replicas run; what each may grow to goes along. */
    async applySizes(appId: string) {
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { appId, sharedVolumeId: null, serverId: { not: null } },
            select: { id: true, state: true, size: true, imageSize: true, serverId: true },
        });
        for (const { id, state, size, imageSize } of volumes)
            if (state === "READY" && size > (imageSize ?? 0))
                await dataAccess.client.appVolume.updateMany({
                    where: { id, state: "READY" },
                    data: { state: "RESIZING", stateError: null },
                });
        for (const serverId of new Set(volumes.flatMap(({ serverId }) => serverId ?? []))) signalNodeWork(serverId);
    }

    /** An attached Volume mounts its original's image. */
    async specVolumes(
        volumes: { id: string; sharedVolumeId?: string | null; containerMountPath: string; readOnly: boolean }[],
    ): Promise<AgentRuntimeSpec["volumes"]> {
        const ids = volumes.map((volume) => volume.sharedVolumeId ?? volume.id);
        const rows = await dataAccess.client.appVolume.findMany({
            where: { id: { in: ids } },
            select: { id: true, handle: true },
        });
        const handles = new Map(rows.map(({ id, handle }) => [id, handle]));
        return volumes.map((volume) => {
            const handle = handles.get(volume.sharedVolumeId ?? volume.id);
            if (!handle) throw new ServiceException(`The Volume at ${volume.containerMountPath} was deleted.`);
            return { volume: handle, path: volume.containerMountPath, readOnly: volume.readOnly, snapshot: null };
        });
    }

    /**
     * A running Replica keeps a deleted Volume's image until it stops. A copy kept apart mounts nowhere, so a lost
     * Server that is back runs nothing on it while a restore elsewhere is open, even before a peer told it so.
     */
    async mountableOn(serverId: string): Promise<Set<string>> {
        const [volumes, deletions, apart] = await Promise.all([
            dataAccess.client.appVolume.findMany({
                where: { serverId, state: { in: MADE } },
                select: { handle: true },
            }),
            dataAccess.client.volumeDeletion.findMany({ where: { serverId }, select: { handle: true } }),
            dataAccess.client.returnedVolume.findMany({ where: { serverId }, select: { handle: true } }),
        ]);
        const mountable = new Set([...volumes, ...deletions].map(({ handle }) => handle));
        return mountable.difference(new Set(apart.map(({ handle }) => handle)));
    }

    /** The Volumes its Agent grows before they are full, each with its largest size. */
    async growthLimitsOn(serverId: string): Promise<VolumeLimit[]> {
        const volumes = await dataAccess.client.appVolume.findMany({
            where: {
                serverId,
                sharedVolumeId: null,
                state: { in: MADE },
                server: { capabilities: { has: "volume.growth" } },
            },
            select: { handle: true, maxSize: true, size: true, imageSize: true },
        });
        return volumes
            .filter((volume) => volume.maxSize * MIB > heldBytes(volume))
            .map(({ handle, maxSize }) => ({ volume: handle, maxBytes: maxSize * MIB }));
    }

    /**
     * Keeps the size of each Volume its Server's Agent grew since the last report. One that a saved size or a restore grows
     * is told by the result of that work instead.
     */
    async recordGrowth(serverId: string, report: StorageReport) {
        const reported = new Map(report.volumes.map(({ id, sizeBytes }) => [id, Math.floor(sizeBytes / MIB)]));
        const volumes = await dataAccess.client.appVolume.findMany({
            where: {
                serverId,
                state: "READY",
                handle: { in: [...reported.keys()] },
                restoreRuns: { none: GROWING },
            },
            select: { id: true, handle: true, appId: true, containerMountPath: true, size: true, imageSize: true },
        });
        for (const { id, handle, appId, containerMountPath, size, imageSize } of volumes) {
            const grown = reported.get(handle) ?? 0;
            const before = imageSize ?? size;
            if (grown * MIB <= imageBytes(before)) continue;
            await dataAccess.client.$transaction(async (tx) => {
                const { count } = await tx.appVolume.updateMany({
                    where: { id, handle, imageSize },
                    data: { imageSize: grown, stateError: null },
                });
                if (count === 0) return;
                await tx.appEvent.create({
                    data: {
                        appId,
                        serverId,
                        reason: "VOLUME_GREW",
                        message: `The Volume at ${containerMountPath} was nearly full, so it grew from ${formatMegabytes(before)} to ${formatMegabytes(grown)}.`,
                        at: new Date(),
                    },
                });
            });
        }
    }

    /** The Volumes of running databases whose restore waits for them to grow (database-restore-run.service.ts). */
    private async growthsOn(client: Client, serverIds: string[]) {
        const restores = await client.restoreRun.findMany({
            where: { ...GROWING, targetVolume: { serverId: { in: serverIds } } },
            select: {
                id: true,
                attempt: true,
                imageSize: true,
                targetVolume: { select: { handle: true, serverId: true, size: true, imageSize: true } },
            },
            orderBy: { createdAt: "asc" },
        });
        return restores.flatMap(({ id, attempt, imageSize, targetVolume: volume }) =>
            volume && imageSize && imageSize > (volume.imageSize ?? 0) ? [{ id, attempt, imageSize, volume }] : [],
        );
    }

    async workFor(serverId: string): Promise<VolumeWork[]> {
        const [volumes, growths] = await Promise.all([
            dataAccess.client.appVolume.findMany({
                where: { serverId, state: { in: ["CREATING", "RESIZING"] } },
                select: { handle: true, state: true, size: true, imageSize: true },
                orderBy: { handle: "asc" },
            }),
            this.growthsOn(dataAccess.client, [serverId]),
        ]);
        // Read after them, the room counts a Volume assigned meanwhile too, so it never goes out with the deletions it
        // needs as though it fitted beside their images.
        const { deletions, short, report } = await this.deletionsDue(serverId);
        // The Agent counts an image until it is deleted, so what the deletions make room for waits for them.
        const made: VolumeWork[] = (short ? [] : volumes).map(({ handle, state, size, imageSize }) =>
            state === "CREATING"
                ? {
                      kind: "volume.create",
                      source: `create:${handle}`,
                      payload: { volume: handle, sizeBytes: (imageSize ?? size) * MIB },
                  }
                : {
                      kind: "volume.resize",
                      source: `resize:${handle}:${size}`,
                      payload: { volume: handle, sizeBytes: size * MIB },
                  },
        );
        // Each attempt is an item of its own: one the Agent refused for room goes out again once its deletions are done.
        const grown: VolumeWork[] = (short ? [] : growths).map(({ id, attempt, imageSize, volume }) => ({
            kind: "volume.resize",
            source: `grow:${id}:${attempt}`,
            payload: { volume: volume.handle, sizeBytes: imageSize * MIB },
        }));
        const deleted: VolumeWork[] = deletions.map(({ handle, inUseAt }) => ({
            kind: "volume.delete",
            source: deletionSource(handle, inUseAt),
            payload: { volume: handle },
        }));
        const quarantined: VolumeWork[] = (await this.unknownOn(serverId, report)).map((handle) => ({
            kind: "volume.quarantine",
            source: `quarantine:${handle}`,
            payload: { volume: handle },
        }));
        return [...made, ...grown, ...deleted, ...quarantined];
    }

    async recordResult(
        serverId: string,
        work: { kind: string; payload: unknown },
        outcome: { state: string; error: string | null; data?: unknown },
    ) {
        const { volume: handle, sizeBytes } = work.payload as { volume: string; sizeBytes?: number };
        const succeeded = outcome.state === "SUCCEEDED";
        const error = outcome.error || "The Server could not do this.";
        if (work.kind === "volume.create") {
            await this.recordCreate(serverId, handle, succeeded ? null : error);
        } else if (work.kind === "volume.resize") {
            await dataAccess.client.appVolume.updateMany({
                where: { handle, serverId, state: "RESIZING" },
                data: succeeded
                    ? { state: "READY", stateError: null, imageSize: Math.round((sizeBytes ?? 0) / MIB) }
                    : { state: "READY", stateError: volumeFailureDetail("grow", error) },
            });
        } else if (work.kind === "volume.delete") {
            await this.recordDelete(serverId, handle, succeeded ? null : error);
        }
        if (!succeeded) console.warn(`[Volumes] ${work.kind} of ${handle} on Server ${serverId} failed: ${error}`);
    }

    /** Refused as in use, it waits for a storage report that shows the image unmounted (deletionFree). */
    private async recordDelete(serverId: string, handle: string, error: string | null) {
        if (error === null) {
            await dataAccess.client.volumeDeletion.deleteMany({ where: { handle, serverId } });
            // An image that waited for this room goes out now.
            signalNodeWork(serverId);
        } else if (refusedInUse(error)) {
            await dataAccess.client.volumeDeletion.updateMany({
                where: { handle, serverId },
                data: { inUseAt: await databaseNow() },
            });
        }
    }

    /**
     * An image refused for room while its Server still has images to delete is made again once they are gone
     * (deletionsDue): the Agent counts them until then.
     */
    private async waitsForDeletions(serverId: string, error: string | null) {
        return refusedForRoom(error) && (await dataAccess.client.volumeDeletion.count({ where: { serverId } })) > 0;
    }

    /**
     * Every image a Server makes besides an App's Volume: refused for room while its Server still has images to
     * delete, `keep` records why it waits with the Agent's refusal, which holds back the Server's images until those
     * deletions are done (refusedForRoomOn). False when it failed for good.
     */
    async waitForDeletions(
        serverId: string,
        error: string | null,
        image: string,
        keep: (wait: string) => Promise<unknown>,
    ): Promise<boolean> {
        if (!error || !(await this.waitsForDeletions(serverId, error))) return false;
        await keep(`${await this.waitWords(serverId, image)}\n${error}`);
        // The deletions it waits for go out now, even those kept until later.
        signalNodeWork(serverId);
        return true;
    }

    private async waitWords(serverId: string, image: string) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { name: true },
        });
        return deletionWaitWords(server?.name ?? "", image);
    }

    /**
     * Whether a Server makes none of these images until its deletions are done (`deletionsDue`). Each says why it
     * waits meanwhile, and no longer once it goes out. One the Agent refused keeps its refusal until then.
     */
    async holdsBack(serverId: string, image: string, waiting: WaitingImage[]): Promise<boolean> {
        if (waiting.length === 0) return false;
        const { short } = await this.deletionsDue(serverId);
        const changed = waiting.filter(({ wait }) => (wait === null) === short);
        if (changed.length === 0) return short;
        const wait = short ? await this.waitWords(serverId, image) : null;
        for (const { wait: from, keep } of changed) await keep(from, wait);
        if (!short) return false;
        // A deletion that ended before this was written saw nothing waiting for it, so it is read again.
        return this.holdsBack(
            serverId,
            image,
            waiting.map((held) => ({ ...held, wait: held.wait ?? wait })),
        );
    }

    /** Refused for room while its Server deletes images, it stays CREATING with the refusal. */
    private async recordCreate(serverId: string, handle: string, error: string | null) {
        const waits = await this.waitsForDeletions(serverId, error);
        const state = error === null ? "READY" : waits ? "CREATING" : "FAILED";
        const stateError = state === "FAILED" && error !== null ? volumeFailureDetail("make", error) : error;
        await dataAccess.client.appVolume.updateMany({
            where: { handle, serverId, state: "CREATING" },
            data: { state, stateError },
        });
        // Its Replicas join the Server's workloads document once the image is there.
        if (state !== "FAILED") signalNodeWork(serverId);
    }

    /**
     * An image a move left is kept on its Server for a day first (volume-move.service.ts), unless the room it takes is
     * needed: the room counts no queued image, so what it promised fits only once they are all gone. Any image the
     * Agent refused for room says so too, whatever the room reads. Only an image nothing mounts goes (deletionFree).
     * `short` holds back every image the Server makes until then. Without a deletion to wait for, the image goes out:
     * the room read from a report older than the last deletion is too small, and the Agent knows what fits.
     */
    async deletionsDue(serverId: string) {
        const [deletions, room, refused, server] = await Promise.all([
            dataAccess.client.volumeDeletion.findMany({
                where: { serverId },
                select: { handle: true, sizeBytes: true, notBefore: true, inUseAt: true },
                orderBy: { handle: "asc" },
            }),
            this.roomOn(dataAccess.client, serverId),
            this.refusedForRoomOn(serverId),
            dataAccess.client.computeNode.findUnique({
                where: { id: serverId },
                select: { storageReport: true, storageReportedAt: true },
            }),
        ]);
        const report = (server?.storageReport ?? null) as StorageReport | null;
        const free = deletions.filter((deletion) => deletionFree(deletion, report, server?.storageReportedAt ?? null));
        const queued = deletions.reduce((sum, { sizeBytes }) => sum + Number(sizeBytes), 0);
        if (deletions.length > 0 && ((room !== null && room < queued) || refused > 0))
            return { deletions: free, short: true, report };
        const now = Date.now();
        return {
            deletions: free.filter(({ notBefore }) => !notBefore || notBefore.getTime() <= now),
            short: false,
            report,
        };
    }

    /** Each image that waits keeps the Agent's refusal where its flow says why it waits (waitForDeletions). */
    private async refusedForRoomOn(serverId: string) {
        const refusal = { contains: NO_ROOM };
        const counts = await Promise.all([
            dataAccess.client.appVolume.count({ where: { serverId, state: "CREATING", stateError: refusal } }),
            dataAccess.client.restoreRun.count({
                where: {
                    status: "RUNNING",
                    volumePhase: { in: ["CREATING", "CLONING"] },
                    errorMessage: refusal,
                    OR: [{ targetServerId: serverId }, { targetServerId: null, targetVolume: { serverId } }],
                },
            }),
            dataAccess.client.restoreRun.count({
                where: { ...GROWING, errorMessage: refusal, targetVolume: { serverId } },
            }),
            dataAccess.client.backupVerification.count({
                where: { serverId, status: "PENDING", taskId: null, errorMessage: refusal },
            }),
            dataAccess.client.databaseUpgrade.count({
                where: { status: "RUNNING", phase: "CLONING", error: refusal, volume: { serverId } },
            }),
            dataAccess.client.appVolume.count({
                where: {
                    movingSince: { not: null },
                    stateError: refusal,
                    moveCopies: {
                        some: { move: { phase: { in: ["COPYING", "FINISHING"] }, targetServerId: serverId } },
                    },
                },
            }),
        ]);
        return counts.reduce((sum, count) => sum + count, 0);
    }

    /** What keeps the App's Replicas from starting on their Volumes' Server, a failed image first. */
    async waitOf(appId: string) {
        const image = {
            state: true,
            stateError: true,
            serverId: true,
            server: {
                select: {
                    name: true,
                    lostAt: true,
                    agentSessions: { where: { closedAt: null }, select: { id: true } },
                },
            },
        } as const;
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { appId },
            select: { containerMountPath: true, ...image, sharedVolume: { select: image } },
            orderBy: { containerMountPath: "asc" },
        });
        const unmade = volumes
            .map(({ containerMountPath, sharedVolume, ...own }) => ({
                path: containerMountPath,
                ...(sharedVolume ?? own),
            }))
            .filter(({ state, server }) => server && (state === "FAILED" || state === "CREATING"));
        const [first] = unmade.toSorted((a, b) => Number(b.state === "FAILED") - Number(a.state === "FAILED"));
        if (!first?.server || !first.serverId) return undefined;
        const { server } = first;
        const volume = { path: first.path, server: server.name, error: first.stateError };
        if (first.state === "FAILED") return volumeWaitWords("FAILED", volume);
        if (server.lostAt || server.agentSessions.length === 0) return volumeWaitWords("UNREACHABLE", volume);
        const deleting = (await this.deletionsDue(first.serverId)).short;
        return volumeWaitWords(deleting ? "DELETING" : "MAKING", volume);
    }

    /** They take room, and a storage report lists them while no Volume names them. */
    private async replacementsOn(client: Client, serverIds: string[]) {
        const [restores, moves, upgrades, testRestores] = await Promise.all([
            client.restoreRun.findMany({
                where: {
                    replacementHandle: { not: null },
                    status: "RUNNING",
                    volumePhase: { not: "SWAPPED" },
                    OR: [
                        { targetServerId: { in: serverIds } },
                        { targetServerId: null, targetVolume: { serverId: { in: serverIds } } },
                    ],
                },
                select: {
                    replacementHandle: true,
                    imageSize: true,
                    targetServerId: true,
                    targetVolume: { select: { serverId: true, size: true, imageSize: true } },
                },
            }),
            client.volumeMoveCopy.findMany({
                where: { move: { phase: { in: OPEN_MOVE }, targetServerId: { in: serverIds } } },
                select: { targetHandle: true, sizeBytes: true, move: { select: { targetServerId: true } } },
            }),
            client.databaseUpgrade.findMany({
                where: { status: "RUNNING", volume: { serverId: { in: serverIds } } },
                select: {
                    replacementHandle: true,
                    previousHandle: true,
                    volume: {
                        select: {
                            serverId: true,
                            size: true,
                            imageSize: true,
                            server: { select: { capabilities: true } },
                        },
                    },
                },
            }),
            this.testImagesOn(client, serverIds),
        ]);
        return [
            ...restores.map(({ replacementHandle, imageSize, targetServerId, targetVolume }) => ({
                serverId: targetServerId ?? targetVolume?.serverId,
                handle: replacementHandle as string,
                bytes: imageBytes(restoredMegabytes({ imageSize }, targetVolume ?? { size: 0, imageSize: null })),
            })),
            ...moves.map(({ targetHandle, sizeBytes, move }) => ({
                serverId: move.targetServerId,
                handle: targetHandle,
                bytes: Number(sizeBytes),
            })),
            // Once the Volume took the copy, its own image is the one no Volume names. The two share the Volume's room.
            ...upgrades.map(({ replacementHandle, previousHandle, volume }) => ({
                serverId: volume.serverId,
                handle: previousHandle ?? replacementHandle,
                bytes: volume.server && countsCopyOnce(volume.server) ? 0 : heldBytes(volume),
            })),
            ...testRestores,
        ];
    }

    /** A copy kept apart after a restore elsewhere goes to returned/, not orphan/. */
    private async unknownOn(serverId: string, report: StorageReport | null) {
        if (!report || report.volumes.length === 0) return [];
        const ids = report.volumes.map(({ id }) => id);
        const named = { where: { handle: { in: ids } }, select: { handle: true } };
        // As of one instant: a Volume and its copy that trade places between two reads would leave one of them unknown.
        const [volumes, deletions, replacements, returned] = await dataAccess.client.$transaction(
            (tx) =>
                Promise.all([
                    tx.appVolume.findMany(named),
                    tx.volumeDeletion.findMany(named),
                    this.replacementsOn(tx, [serverId]),
                    tx.returnedVolume.findMany(named),
                ]),
            { isolationLevel: "RepeatableRead" },
        );
        const known = [...volumes, ...deletions, ...replacements, ...returned].map(({ handle }) => handle);
        return unknownImages(report, new Set(known));
    }

    async usageOfApp(appId: string, filesystemUsed?: FilesystemUsed) {
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { appId },
            select: { id: true, sharedVolume: { select: imageSelect }, ...imageSelect },
        });
        return volumes.flatMap(({ id, sharedVolume, ...own }) => {
            const usage = imageUsage(sharedVolume ?? own, filesystemUsed);
            return usage
                ? [{ volumeId: sharedVolume ? (own.sharedVolumeId ?? id) : id, usedBytes: usage.usedBytes }]
                : [];
        });
    }

    async usageOfOrganization(
        organizationId: string,
        filesystemUsed?: FilesystemUsed,
    ): Promise<AppVolumeMonitoringUsageModel[]> {
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { app: { project: { organizationId } } },
            select: {
                id: true,
                containerMountPath: true,
                appId: true,
                sharedVolume: { select: imageSelect },
                ...imageSelect,
                app: {
                    select: {
                        name: true,
                        projectId: true,
                        environmentId: true,
                        project: { select: { name: true } },
                        environment: { select: { name: true, computeId: true, compute: { select: { name: true } } } },
                    },
                },
            },
        });
        const rows = volumes.flatMap(({ id, sharedVolume, app, containerMountPath, appId, ...own }) => {
            const usage = imageUsage(sharedVolume ?? own, filesystemUsed);
            if (!usage) return [];
            return [
                {
                    computeId: app.environment.computeId,
                    computeName: app.environment.compute.name,
                    projectId: app.projectId,
                    projectName: app.project.name,
                    environmentId: app.environmentId,
                    environmentName: app.environment.name,
                    appName: app.name,
                    appId,
                    volumeId: id,
                    mountPath: containerMountPath,
                    ...usage,
                    maxBytes: (sharedVolume ?? own).maxSize * MIB,
                    isBaseVolume: !sharedVolume,
                },
            ];
        });
        return rows.sort((a, b) => a.projectName.localeCompare(b.projectName) || a.appName.localeCompare(b.appName));
    }

    private async baseVolumesOf(client: Client, appId: string) {
        const select = { id: true, size: true, state: true, serverId: true } as const;
        const own = await client.appVolume.findMany({
            where: { appId },
            select: { ...select, sharedVolume: { select } },
        });
        const byId = new Map(
            own
                .map(({ sharedVolume, ...volume }) => (sharedVolume ? sharedVolume : volume))
                .map((volume) => [volume.id, volume]),
        );
        return [...byId.values()];
    }
}

const volumeService = new VolumeService();
export default volumeService;

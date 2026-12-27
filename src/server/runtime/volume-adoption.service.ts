import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import rolloutService from "./rollout.service";
import { mountedImages, type StorageReport } from "./volume.utils";
import { type MovedImage, newestMoved } from "./volume-adoption.utils";
import { handOver } from "./volume-hand-over.utils";
import volumeMoveService from "./volume-move.service";
import { OPEN_MOVE } from "./volume-move.utils";

type Client = Pick<Prisma.TransactionClient, "volumeDeletion" | "returnedVolume">;
type GroupOfVolume = Awaited<ReturnType<typeof volumeMoveService.groupOf>>;
type Adopted = GroupOfVolume["groupVolumes"][number] & { image: MovedImage };

/**
 * A restore of the control plane to before a Volume moved brings back the image the move left, while its Apps went on
 * writing the one it made. The Servers report which Volume each image is that a move made, so the newest one is taken
 * up as though the move ended now, before any Server is told what to run.
 */
class VolumeAdoptionService {
    /** Only a held Compute's, whose Servers all sent their storage report since. */
    async adoptMoved(computeId: string): Promise<void> {
        const servers = await dataAccess.client.computeNode.findMany({
            where: { computeId, storageReport: { not: { equals: null } } },
            select: { id: true, storageReport: true },
        });
        const reports = servers.map(({ id, storageReport }) => ({
            serverId: id,
            report: storageReport as unknown as StorageReport,
        }));
        const newest = newestMoved(reports, await this.givenUp(dataAccess.client, reports));
        const inUse = new Set(reports.flatMap(({ report }) => mountedImages(report)));
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { id: { in: [...newest.keys()] }, sharedVolumeId: null, app: { environment: { computeId } } },
            select: { id: true, handle: true, app: { select: { project: { select: { organizationId: true } } } } },
            orderBy: { id: "asc" },
        });
        const done = new Set<string>();
        for (const { id, handle, app } of volumes) {
            // The Apps still run on the one Fastploy knows: the move that made the other gave up.
            if (done.has(id) || newest.get(id)?.handle === handle || inUse.has(handle)) continue;
            const group = await volumeMoveService.groupOf(app.project.organizationId, id);
            for (const volume of group.groupVolumes) done.add(volume.id);
            await this.adopt(computeId, id, group, newest);
        }
    }

    /** Images queued for deletion, and those kept for their owner only. */
    private async givenUp(client: Client, reports: { report: StorageReport }[]) {
        const handles = reports.flatMap(({ report }) => report.volumes.flatMap(({ id, moved }) => (moved ? [id] : [])));
        const named = { where: { handle: { in: handles } }, select: { handle: true } };
        const [deletions, returned] = await Promise.all([
            client.volumeDeletion.findMany(named),
            client.returnedVolume.findMany(named),
        ]);
        return new Set([...deletions, ...returned].map(({ handle }) => handle));
    }

    private async adopt(
        computeId: string,
        volumeId: string,
        { group, groupVolumes }: GroupOfVolume,
        newest: Map<string, MovedImage>,
    ) {
        const adopted = groupVolumes.flatMap((volume): Adopted[] => {
            const image = newest.get(volume.id);
            return image && image.handle !== volume.handle ? [{ ...volume, image }] : [];
        });
        const [target, ...others] = new Set(adopted.map(({ image }) => image.serverId));
        const [source] = new Set(groupVolumes.map(({ serverId }) => serverId));
        // Its Apps run on one Server, so a move brings all of them or none.
        if (!target || !source || others.length > 0 || adopted.length !== groupVolumes.length) {
            console.warn(
                `[Restore] Volume ${volumeId} has a newer image that a move made, but not every Volume of its Apps ` +
                    "has: they stay where the restored database has them, and the newer image is kept in orphan/.",
            );
            return;
        }
        for (const appId of group.appIds) await rolloutService.stopAll(appId);
        const now = new Date();
        await dataAccess.client.$transaction(async (tx) => {
            const ids = adopted.map(({ id }) => id);
            await tx.volumeMove.deleteMany({
                where: {
                    phase: { in: [...OPEN_MOVE, "SCHEDULED"] },
                    OR: [{ volumeId: { in: ids } }, { copies: { some: { volumeId: { in: ids } } } }],
                },
            });
            for (const { id, handle, serverId, image } of adopted) {
                await handOver(
                    tx,
                    {
                        volumeId: id,
                        sourceServerId: serverId ?? source,
                        sourceHandle: handle,
                        targetServerId: image.serverId,
                        targetHandle: image.handle,
                        sizeBytes: BigInt(image.sizeBytes),
                    },
                    now,
                );
            }
            await tx.volumeMove.create({
                data: {
                    computeId,
                    volumeId,
                    sourceServerId: source,
                    targetServerId: target,
                    appIds: group.appIds,
                    phase: "ADOPTED",
                    stoppedAt: now,
                    endedAt: now,
                    copies: {
                        create: adopted.map(({ id, handle, image }) => ({
                            volumeId: id,
                            sourceHandle: handle,
                            targetHandle: image.handle,
                            sizeBytes: BigInt(image.sizeBytes),
                        })),
                    },
                },
            });
            await tx.appEvent.createMany({
                data: group.appIds.map((appId) => ({
                    appId,
                    serverId: target,
                    reason: "VOLUME_MOVED",
                    message:
                        "Fastploy's database was restored to before this App's data moved to another Server. Fastploy found the moved data there, and the App starts with it.",
                    at: now,
                })),
            });
        });
        console.log(`[Restore] Volume ${volumeId} moved to Server ${target} in the lost time: its Apps go on there.`);
    }
}

const volumeAdoptionService = new VolumeAdoptionService();
export default volumeAdoptionService;

import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import volumeAdoptionService from "./volume-adoption.service";

const HOLDING_SERVERS = {
    status: { notIn: ["ENROLLING", "DECOMMISSIONING", "CLEANED"] },
} satisfies Prisma.ComputeNodeWhereInput;

/** Ends the hold of a restored control plane (control-plane-restore.service.ts). */
class ControlPlaneReleaseService {
    private readonly waiting = new Map<string, string>();

    /**
     * Each Server must have renewed its lease and, where it has Volumes' images, listed them since the hold began. A
     * Volume that moved in the lost time is taken up first.
     */
    async releaseAdopted(): Promise<string[]> {
        const computes = await dataAccess.client.compute.findMany({
            where: { restoreHeldSince: { not: null } },
            select: {
                id: true,
                restoreHeldSince: true,
                nodes: {
                    where: HOLDING_SERVERS,
                    select: {
                        id: true,
                        name: true,
                        storageReportedAt: true,
                        lease: { select: { renewedAt: true } },
                    },
                },
            },
        });
        const released: string[] = [];
        for (const { id, restoreHeldSince, nodes } of computes) {
            if (!restoreHeldSince) continue;
            const awaited = nodes.filter(
                ({ lease, storageReportedAt }) =>
                    !lease ||
                    lease.renewedAt <= restoreHeldSince ||
                    (storageReportedAt && storageReportedAt <= restoreHeldSince),
            );
            if (awaited.length > 0) {
                this.logWaiting(id, awaited.map(({ name }) => name).join(", "));
                continue;
            }
            try {
                await volumeAdoptionService.adoptMoved(id);
            } catch (error) {
                // Released without, the Apps would start with the data from before the move.
                console.error(`[Restore] Compute ${id} stays held: its moved Volumes were not taken up.`, error);
                continue;
            }
            // Another pass may have released it, or a renewal held it again since.
            const { count } = await dataAccess.client.compute.updateMany({
                where: { id, restoreHeldSince },
                data: { restoreHeldSince: null },
            });
            if (count === 0) continue;
            this.waiting.delete(id);
            console.log(`[Restore] Every Server of Compute ${id} reported what it holds: its documents go out again.`);
            for (const node of nodes) signalNodeWork(node.id);
            released.push(id);
        }
        return released;
    }

    private logWaiting(computeId: string, names: string) {
        if (this.waiting.get(computeId) === names) return;
        this.waiting.set(computeId, names);
        console.warn(
            `[Restore] Compute ${computeId} stays held until these Servers report since the restore: ${names}. A Server ` +
                "that will not come back must be removed from the Compute.",
        );
    }
}

const controlPlaneReleaseService = new ControlPlaneReleaseService();
export default controlPlaneReleaseService;

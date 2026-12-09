import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";

type Transaction = Prisma.TransactionClient;

const HOLDING_SERVERS = {
    generation: 2,
    status: { notIn: ["ENROLLING", "DECOMMISSIONING", "CLEANED"] },
} satisfies Prisma.ComputeNodeWhereInput;

type Cluster = { systemIdentifier: string; timeline: number };

/**
 * After a restore the database lost what happened since its point, and the Agents still hold it. So on another cluster
 * every Compute is held, sending no workloads or network document and moving no Cron job, until every Server of the
 * Compute renewed its lease and its renewal adopted the epochs and generation the Agent holds.
 */
class ControlPlaneRestoreService {
    private readonly waiting = new Map<string, string>();

    /** Runs at startup, before the API and the worker. */
    async detect(): Promise<boolean> {
        const cluster = await this.cluster();
        const recorded = await dataAccess.client.controlPlaneDatabase.findUnique({ where: { id: 1 } });
        const restored =
            !!recorded &&
            (recorded.systemIdentifier !== cluster.systemIdentifier || recorded.timeline !== cluster.timeline);
        await dataAccess.client.$transaction(async (tx) => {
            if (restored) {
                await tx.$executeRaw`
                    UPDATE "Compute" SET "restoreHeldSince" = clock_timestamp() WHERE "status" <> 'DECOMMISSIONING'`;
            }
            await tx.controlPlaneDatabase.upsert({
                where: { id: 1 },
                create: { id: 1, ...cluster },
                update: { ...cluster, recordedAt: new Date() },
            });
        });
        if (restored) {
            console.warn(
                `[Restore] The database runs on cluster ${cluster.systemIdentifier} timeline ${cluster.timeline}, ` +
                    `not ${recorded.systemIdentifier} timeline ${recorded.timeline}: it was restored. Every Compute ` +
                    "is held until each of its Servers reported what it holds.",
            );
        }
        return restored;
    }

    private async cluster(): Promise<Cluster> {
        const [cluster] = await dataAccess.client.$queryRaw<Cluster[]>`
            SELECT system_identifier::text AS "systemIdentifier",
                ('x' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8))::bit(32)::int AS "timeline"
            FROM pg_control_system()`;
        if (!cluster) throw new Error("PostgreSQL did not name its cluster.");
        return cluster;
    }

    async held(computeId: string): Promise<boolean> {
        const compute = await dataAccess.client.compute.findUnique({
            where: { id: computeId },
            select: { restoreHeldSince: true },
        });
        return !!compute?.restoreHeldSince;
    }

    /**
     * Only a restore leaves an Agent with a later workloads document than the control plane remembers. Runs in the
     * renewal's transaction.
     */
    async holdBehind(tx: Transaction, serverId: string): Promise<void> {
        const held = await tx.$executeRaw`
            UPDATE "Compute" SET "restoreHeldSince" = clock_timestamp()
            WHERE "restoreHeldSince" IS NULL AND "id" = (SELECT "computeId" FROM "ComputeNode" WHERE "id" = ${serverId})`;
        if (held > 0) {
            console.warn(
                `[Restore] Server ${serverId} applied a later workloads document than the control plane remembers: ` +
                    "its Compute is held until each of its Servers reported what it holds.",
            );
        }
    }

    async releaseAdopted(): Promise<string[]> {
        const computes = await dataAccess.client.compute.findMany({
            where: { restoreHeldSince: { not: null } },
            select: {
                id: true,
                restoreHeldSince: true,
                nodes: {
                    where: HOLDING_SERVERS,
                    select: { id: true, name: true, lease: { select: { renewedAt: true } } },
                },
            },
        });
        const released: string[] = [];
        for (const { id, restoreHeldSince, nodes } of computes) {
            if (!restoreHeldSince) continue;
            const awaited = nodes.filter(({ lease }) => !lease || lease.renewedAt <= restoreHeldSince);
            if (awaited.length > 0) {
                this.logWaiting(id, awaited.map(({ name }) => name).join(", "));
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

const controlPlaneRestoreService = new ControlPlaneRestoreService();
export default controlPlaneRestoreService;

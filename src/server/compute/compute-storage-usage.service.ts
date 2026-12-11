import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import backupPolicyUtils from "../backups/backup-policy.utils";
import { liveChanges } from "../utils/live-changes.utils";
import computeStorageService, { type ComputeStorage } from "./compute-storage.service";
import {
    latestRows,
    registryPrefix,
    type StorageConsumer,
    type StorageUsageTotals,
    totalsOf,
    walCredentialPrefix,
} from "./compute-storage.utils";

const DAY_MS = 24 * 60 * 60_000;
const KEPT_DAYS = 90;
const CONSIDERED_MS = 7 * DAY_MS;
/** Longer than any layer's upload takes: a build ends within hours. */
const UPLOAD_ABANDONED_MS = DAY_MS;
/** A listing reads a page of 1000 objects at a time. */
const COMPUTE_CONCURRENCY = 2;

/** The UTC day a moment falls on, as Prisma stores a `@db.Date`. */
const dayOf = (moment: Date) => new Date(Math.floor(moment.getTime() / DAY_MS) * DAY_MS);

type MeteredPrefix = { consumer: StorageConsumer; prefix: string; storage: ComputeStorage };

type ComputeStorageUsageView = StorageUsageTotals & {
    computeId: string;
    computeName: string;
    storageConnectionId: string | null;
};

async function meteredPrefixes(compute: { id: string; organizationId: string }): Promise<MeteredPrefix[]> {
    const prefixes: MeteredPrefix[] = [];
    const registry = await computeStorageService.forRegistry(compute.id, compute.organizationId);
    if (registry)
        prefixes.push({
            consumer: "REGISTRY",
            prefix: registryPrefix(compute.organizationId, compute.id),
            storage: registry,
        });
    const policies = await dataAccess.client.backupPolicy.findMany({
        where: { computeId: compute.id, kind: "POSTGRES_PHYSICAL", deletedAt: null },
        select: { id: true, storageConnection: true },
        orderBy: { id: "asc" },
    });
    for (const policy of policies) {
        const storage = computeStorageService.forConnection(policy.storageConnection);
        if (storage)
            prefixes.push({
                consumer: "WAL",
                prefix: walCredentialPrefix(backupPolicyUtils.walPrefix(compute.organizationId, policy.id)),
                storage,
            });
    }
    return prefixes;
}

/** On Fastploy Backups, WAL counts toward the allowance; registry layers do not. */
class ComputeStorageUsageService {
    async measure(now = new Date()): Promise<void> {
        const computes = await dataAccess.client.compute.findMany({
            where: { generation: { gte: 2 }, status: { not: "DECOMMISSIONING" } },
            select: { id: true, organizationId: true },
        });
        await mapConcurrent(computes, COMPUTE_CONCURRENCY, (compute) =>
            this.measureCompute(compute, now).then(
                () => liveChanges.publish({ topic: "organization", id: compute.organizationId, kind: "connections" }),
                (error: unknown) => console.warn("[Storage usage] Listing failed", compute.id, error),
            ),
        );
        await dataAccess.client.computeStorageUsage.deleteMany({
            where: { day: { lt: new Date(dayOf(now).getTime() - KEPT_DAYS * DAY_MS) } },
        });
    }

    /** All of them, or none. */
    async measureCompute(compute: { id: string; organizationId: string }, now = new Date()): Promise<void> {
        const day = dayOf(now);
        const rows = [];
        for (const { consumer, prefix, storage } of await meteredPrefixes(compute)) {
            if (consumer === "REGISTRY") await this.abortAbandonedUploads(compute.id, storage, prefix, now);
            const { bytes, objects } = await computeStorageService.measure(storage, prefix);
            rows.push({
                computeId: compute.id,
                day,
                consumer,
                prefix,
                storageConnectionId: storage.connectionId,
                bytes: BigInt(bytes),
                objects,
                measuredAt: now,
            });
        }
        await dataAccess.client.$transaction([
            dataAccess.client.computeStorageUsage.deleteMany({ where: { computeId: compute.id, day } }),
            dataAccess.client.computeStorageUsage.createMany({ data: rows }),
        ]);
    }

    /**
     * A push cut halfway leaves its layer's parts in the bucket. The registry forgets such an upload after ten hours
     * but only deletes finished objects, and no listing of the bucket shows the parts.
     */
    private async abortAbandonedUploads(computeId: string, storage: ComputeStorage, prefix: string, now: Date) {
        const before = new Date(now.getTime() - UPLOAD_ABANDONED_MS);
        await computeStorageService.abortUploads(storage, prefix, before).then(
            (aborted) => {
                if (aborted) console.log(`[Registry] Ended ${aborted} abandoned uploads in ${computeId}'s registry.`);
            },
            (error: unknown) =>
                console.warn(`[Registry] Abandoned uploads stay in ${computeId}'s registry for now.`, error),
        );
    }

    async forOrganization(organizationId: string, now = new Date()): Promise<ComputeStorageUsageView[]> {
        const computes = await dataAccess.client.compute.findMany({
            where: { organizationId, status: { not: "DECOMMISSIONING" } },
            select: { id: true, name: true },
            orderBy: { name: "asc" },
        });
        const rows = await dataAccess.client.computeStorageUsage.findMany({
            where: {
                computeId: { in: computes.map(({ id }) => id) },
                day: { gte: new Date(now.getTime() - CONSIDERED_MS) },
            },
            select: {
                computeId: true,
                storageConnectionId: true,
                day: true,
                consumer: true,
                bytes: true,
                measuredAt: true,
            },
        });
        const latest = latestRows(rows);
        return computes.flatMap(({ id, name }) => {
            const own = latest.filter(({ computeId }) => computeId === id);
            const byBucket = Map.groupBy(own, ({ storageConnectionId }) => storageConnectionId);
            return Array.from(byBucket, ([storageConnectionId, bucketRows]) => ({
                computeId: id,
                computeName: name,
                storageConnectionId,
                ...totalsOf(bucketRows),
            }));
        });
    }
}

const computeStorageUsageService = new ComputeStorageUsageService();
export default computeStorageUsageService;

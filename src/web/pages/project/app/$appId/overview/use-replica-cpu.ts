import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { ReplicaCpu } from "@/shared/model/metrics.model";
import { useApiQuery } from "@/web/lib/api/use-api";

/** How often the Overview reads each Replica's CPU: the Compute's live sample is no fresher. */
const REFRESH_MS = 10_000;
/** Readings a Replica card's line holds, four minutes of them. */
export const REPLICA_READINGS = 24;

type Readings = { seen: number; byReplica: Map<string, number[]> };

/**
 * Each answer's readings added to the ones before, at most `REPLICA_READINGS` a Replica; a Replica the answer leaves
 * out keeps its line, since a Replica the Compute missed once is still running.
 */
export function addReadings(byReplica: Map<string, number[]>, answer: ReplicaCpu[]) {
    const next = new Map(byReplica);
    for (const { replicaId, cpuCores } of answer)
        next.set(replicaId, [...(byReplica.get(replicaId) ?? []), cpuCores].slice(-REPLICA_READINGS));
    return next;
}

/**
 * Each of the App's Replicas' CPU while the Overview is open, oldest reading first. Nothing stores it per Replica, so
 * the lines start when the panel opens and grow with each reading.
 */
export function useReplicaCpu(appId: string, enabled: boolean) {
    const live = useApiQuery(
        appContracts.getLiveReplicaCpu,
        { params: { appId } },
        { enabled, refetchInterval: REFRESH_MS },
    );
    const [readings, setReadings] = useState<Readings>({ seen: 0, byReplica: new Map() });
    if (live.data && live.dataUpdatedAt !== readings.seen) {
        const next = { seen: live.dataUpdatedAt, byReplica: addReadings(readings.byReplica, live.data) };
        setReadings(next);
        return next.byReplica;
    }
    return readings.byReplica;
}

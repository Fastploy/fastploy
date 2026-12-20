import type { ReplicaInfoModel } from "@/shared/model/replica-info.model";

/** A Replica a shell can open in: running on a Server that answers. */
export const openable = (replica: ReplicaInfoModel) =>
    replica.phase === "RUNNING" && replica.serverReach === "CONNECTED";

/**
 * The Replica a shell opens in: the one asked for while it runs, else the first one that serves traffic, else the
 * first that runs at all, as one still starting up.
 */
export function shellReplica(replicas: readonly ReplicaInfoModel[], wanted?: string) {
    const running = replicas.filter(openable);
    return (
        running.find(({ replicaId }) => replicaId === wanted) ??
        running.find(({ ready, draining }) => ready && !draining) ??
        running[0]
    );
}

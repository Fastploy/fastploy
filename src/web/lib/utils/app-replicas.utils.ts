import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";

/**
 * "2 of 3 Replicas ready" for a running App with fewer Replicas ready than it runs: it keeps serving on the ready
 * ones, so it stays Running. Undefined while every Replica is ready or the App is not running.
 */
export function partlyReady(live: AppLiveStatusModel | undefined) {
    if (live?.deploymentStatus !== "DEPLOYED" || !live.replicas) return undefined;
    const ready = live.readyReplicas ?? 0;
    return ready < live.replicas ? `${ready} of ${live.replicas} Replicas ready` : undefined;
}

/** "2/2 replicas running", or "Running · 2 of 3 Replicas ready"; undefined until the live status has reported. */
export function replicaSummary(live: AppLiveStatusModel | undefined, everDeployed: boolean) {
    if (!live) return everDeployed ? undefined : "Not deployed yet";
    if (!live.hasDeployment) return "Not deployed yet";
    if (live.replicas === undefined) return undefined;
    if (live.replicas === 0) return "Stopped";
    const partly = partlyReady(live);
    return partly ? `Running · ${partly}` : `${live.readyReplicas ?? 0}/${live.replicas} replicas running`;
}

/** What a partly ready App means for whoever reads it, in plain words; undefined while every Replica is ready. */
export function notReadyNote(live: AppLiveStatusModel | undefined) {
    return partlyReady(live) ? "The App runs on the ready ones. Logs below say why." : undefined;
}

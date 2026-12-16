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

/**
 * "3 Replicas" while every one is ready, else "2 of 3 Replicas ready"; undefined until the live status has reported. An
 * App whose Servers don't answer reads Unknown, as its Replicas may still run there.
 */
export function replicaSummary(live: AppLiveStatusModel | undefined, everDeployed: boolean) {
    if (!live) return everDeployed ? undefined : "Not deployed yet";
    if (!live.hasDeployment) return "Not deployed yet";
    if (live.replicas === undefined) return undefined;
    if (live.replicas === 0) return "Stopped";
    if (live.deploymentStatus === "UNKNOWN") return "Unknown";
    const ready = live.readyReplicas ?? 0;
    if (ready < live.replicas) return `${ready} of ${live.replicas} Replicas ready`;
    return `${live.replicas} ${live.replicas === 1 ? "Replica" : "Replicas"}`;
}

/**
 * What a partly ready or Unknown App means for whoever reads it, in plain words, naming the Server that was lost or
 * can't be reached; undefined while every Replica is ready.
 */
export function notReadyNote(live: AppLiveStatusModel | undefined) {
    if (live?.deploymentStatus === "UNKNOWN") return live.serverReason ?? undefined;
    if (!partlyReady(live)) return undefined;
    return `The App runs on the ready ones. ${live?.serverReason ?? "Logs below say why."}`;
}

/**
 * What a rollout whose Replicas are all ready still does: it checks they stay up for its minimum ready time before the
 * deploy is done, so "2/2" beside Deploying never looks stuck. Undefined otherwise.
 */
export function confirmingNote(live: Pick<AppLiveStatusModel, "deploymentStatus" | "confirming"> | undefined) {
    if (live?.deploymentStatus !== "DEPLOYING" || !live.confirming) return undefined;
    return "Every Replica is ready. Fastploy checks they stay up before the deploy is done.";
}

/** When the App's status dates from: the Stop while it reads stopped, else its Deployment. */
export function statusSince(
    live: Pick<AppLiveStatusModel, "deploymentStatus" | "deploymentStartedAt" | "stoppedAt"> | undefined,
) {
    const stopped = live?.deploymentStatus === "SHUTDOWN" || live?.deploymentStatus === "SHUTTING_DOWN";
    return (stopped && live?.stoppedAt) || live?.deploymentStartedAt;
}

/** A rollout's progress once it is rolling out: how many of the Replicas it asks for are ready; empty otherwise. */
export function rolloutProgress(
    live: Pick<AppLiveStatusModel, "deploymentStatus" | "replicas" | "readyReplicas"> | undefined,
) {
    const replicas = live?.replicas ?? 0;
    const ready = live?.readyReplicas ?? 0;
    return live?.deploymentStatus === "DEPLOYING" && replicas > 1 && ready < replicas
        ? ` · ${ready} of ${replicas} Replicas`
        : "";
}

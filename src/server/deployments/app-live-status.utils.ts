import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";

type AppIdentity = Pick<AppLiveStatusModel, "appId" | "appName" | "projectId" | "projectName" | "environmentId">;

type LatestDeployment = {
    id: string;
    status: string;
    errorMessage: string | null;
    createdAt: Date;
    buildJobName: string | null;
};

type LatestRollout = {
    deploymentId: string;
    replicas: number;
    acceptedAt: Date | null;
    endedAt: Date | null;
    deployment: { createdAt: Date };
};

/** As its Server last reported it. */
export type LiveReplica = { desiredState: string; phase: string; ready: boolean; message: string | null };

/** All of it in PostgreSQL. */
export type AppLiveFacts = {
    app: AppIdentity & { desiredState: string };
    /** Follows its Servers' sessions and heartbeats. */
    computeStatus: string;
    latest?: LatestDeployment;
    rollout?: LatestRollout;
    replicas: LiveReplica[];
};

/** Replicas that are gone, or on their way out, never count. */
const GONE = new Set(["STOPPED", "LOST"]);

/**
 * An App on a Compute that can't be reached reads Unknown, never Failed; one with fewer Replicas ready than it runs
 * stays Running, and the dashboard says "Running · n of m Replicas ready".
 */
export function appLiveStatus(facts: AppLiveFacts): AppLiveStatusModel {
    const running = runningStatus(facts);
    if (facts.computeStatus === "UNREACHABLE") return { ...running, deploymentStatus: "UNKNOWN", errorMessage: null };
    return withRequest(running, facts);
}

function runningStatus({ app, rollout, replicas }: AppLiveFacts): AppLiveStatusModel {
    const { desiredState, ...identity } = app;
    if (!rollout) return { ...identity, deploymentStatus: "SHUTDOWN", hasDeployment: false, notReadyReason: null };
    const wanted = desiredState === "STOPPED" ? 0 : rollout.replicas;
    const live = replicas.filter(({ desiredState: desired, phase }) => desired !== "STOP" && !GONE.has(phase));
    const ready = Math.min(wanted, live.filter((replica) => replica.ready && replica.desiredState === "RUN").length);
    const notReady = ready < wanted ? live.find((replica) => !replica.ready && replica.message) : undefined;
    return {
        ...identity,
        deploymentStatus: runningWord(rollout, wanted, ready, live.length),
        replicas: wanted,
        readyReplicas: ready,
        notReadyReason: notReady?.message ?? null,
        errorMessage: null,
        hasDeployment: true,
        deploymentId: rollout.deploymentId,
        deploymentStartedAt: rollout.deployment.createdAt.toISOString(),
    };
}

/**
 * A stopped App is shutting down while a Replica still runs; a rollout under way is deploying; an App with a ready
 * Replica runs; one whose accepted version has none left has failed.
 */
function runningWord(rollout: LatestRollout, wanted: number, ready: number, live: number) {
    if (wanted === 0) return live > 0 ? "SHUTTING_DOWN" : "SHUTDOWN";
    if (!rollout.acceptedAt && !rollout.endedAt) return "DEPLOYING";
    return ready > 0 ? "DEPLOYED" : "ERROR";
}

/**
 * The latest request over what runs: queued while nothing ran yet, building, rolling out before its rollout opened,
 * or failed, its own rollout included, unless what runs came from a newer Deployment.
 */
function withRequest(running: AppLiveStatusModel, { latest, rollout }: AppLiveFacts): AppLiveStatusModel {
    if (!latest) return running;
    const failure = { deploymentStatus: "ERROR" as const, errorMessage: latest.errorMessage };
    if (latest.id === rollout?.deploymentId) return latest.status === "ERROR" ? { ...running, ...failure } : running;
    const request = { deploymentId: latest.id, deploymentStartedAt: latest.createdAt.toISOString() };
    switch (latest.status) {
        case "PENDING":
            return running.hasDeployment ? running : { ...running, ...request, deploymentStatus: "PENDING" };
        case "BUILDING":
            return {
                ...running,
                ...request,
                deploymentStatus: "BUILDING",
                ...(latest.buildJobName ? { buildJobName: latest.buildJobName } : {}),
            };
        case "DEPLOYING":
            return { ...running, ...request, deploymentStatus: "DEPLOYING" };
        case "ERROR":
            if (rollout && rollout.deployment.createdAt > latest.createdAt) return running;
            return { ...running, ...request, ...failure };
        default:
            return running;
    }
}

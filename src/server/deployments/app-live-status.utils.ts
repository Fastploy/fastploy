import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { ReplicaPlacement, ServerReach } from "@/shared/model/replica-info.model";
import { clearsAsItStarts, START_GRACE_MS } from "../runtime/rollout-decide.utils";
import type { HoldingWork } from "../runtime/volume-work-holds.utils";

type AppIdentity = Pick<AppLiveStatusModel, "appId" | "appName" | "projectId" | "projectName" | "environmentId">;

type LatestDeployment = {
    id: string;
    status: string;
    errorMessage: string | null;
    createdAt: Date;
    buildJobName: string | null;
};

type LatestRollout = {
    id: string;
    deploymentId: string;
    replicas: number;
    minReadySeconds: number;
    startedAt: Date;
    acceptedAt: Date | null;
    endedAt: Date | null;
    /** `_count.rollouts`: its rollouts, more than one once a Start or a restart rolled it out again. */
    deployment: { createdAt: Date; _count: { rollouts: number } };
};

export type ReplicaServer = { name: string; reach: ServerReach; lossConfirmed: boolean };

/** As its Server last reported it; a Server that doesn't answer leaves that report standing. */
export type LiveReplica = {
    id: string;
    desiredState: string;
    phase: string;
    ready: boolean;
    message: string | null;
    /** When its container last started; none before it ran. */
    startedAt: Date | null;
    /** The rollout that started it. */
    rolloutId: string | null;
    /** The Replica it replaces on another Server, which serves until this one is available. */
    replacesId: string | null;
    server: ReplicaServer;
};

/** All of it in PostgreSQL. */
export type AppLiveFacts = {
    /**
     * `keepsData`: it has Volumes, which live on its Server and never move by themselves. `stoppedAt`: when someone
     * last stopped it.
     */
    app: AppIdentity & { desiredState: string; stoppedAt: Date | null; keepsData: boolean; startPeriodSeconds: number };
    /** Follows its Servers' sessions and heartbeats. */
    computeStatus: string;
    latest?: LatestDeployment;
    rollout?: LatestRollout;
    /** The last accepted rollout, when the newest one failed: the Replicas that serve are its. */
    serving?: { id: string; replicas: number };
    replicas: LiveReplica[];
    /** Work on its Volume that stopped it and starts it again once it ends. */
    holdingWork?: HoldingWork;
    now: Date;
};

/** Replicas that are gone, or on their way out, never count. */
const GONE = new Set(["STOPPED", "LOST"]);

const isServing = ({ desiredState, ready, server }: LiveReplica) =>
    desiredState === "RUN" && ready && server.reach === "CONNECTED";

/**
 * The Replicas the count counts from and the list shows, so the two agree throughout a rollout: none told to stop,
 * yielded to a higher priority class or draining; a Replica that replaces another on another Server once that one no
 * longer serves; and no more ready ones than the App runs. A rollout's new Replica is ready a moment before an old one
 * drains (`rollout.machine.ts`), and the old one gives way first.
 */
function countedReplicas(replicas: LiveReplica[], wanted: number, rolloutId: string) {
    const staying = replicas.filter(({ desiredState, phase }) => desiredState === "RUN" && !GONE.has(phase));
    const replaced = new Set(staying.filter(isServing).map(({ id }) => id));
    const counted = staying.filter(({ replacesId }) => !replacesId || !replaced.has(replacesId));
    const serving = counted.flatMap((replica, index) => (isServing(replica) ? [index] : []));
    const older = (index: number) => Number(counted[index]?.rolloutId !== rolloutId);
    // Older rollouts' Replicas give way first, oldest first: the sort keeps the list's order within each.
    const surplus = new Set(
        serving.toSorted((a, b) => older(b) - older(a)).slice(0, Math.max(0, serving.length - wanted)),
    );
    return counted.filter((_, index) => !surplus.has(index));
}

/**
 * An App on a Compute that can't be reached reads Unknown, never Failed; one with fewer Replicas ready than it runs
 * stays Running, and the dashboard says "Running · n of m Replicas ready". A Replica on a Server that was lost or
 * can't be reached is never ready: the proxy serves none on a lost Server (`proxy-config.service.ts`), and Fastploy
 * can't tell whether one on an unreachable Server runs.
 */
export function appLiveStatus(facts: AppLiveFacts): AppLiveStatusModel {
    const running = runningStatus(facts);
    const status =
        facts.computeStatus === "UNREACHABLE"
            ? { ...running, deploymentStatus: "UNKNOWN" as const, errorMessage: null }
            : held(withRequest(running, facts), facts.holdingWork);
    return { ...status, stoppedAt: stoppedTime(status, facts.app) };
}

/** Its Replicas stop on purpose for the work, so none ready is no failure: it reads as the work until it starts again. */
function held(status: AppLiveStatusModel, work: HoldingWork | undefined): AppLiveStatusModel {
    return work ? { ...status, deploymentStatus: work, errorMessage: null, notReadyReason: null } : status;
}

const STOPPED_WORDS = new Set(["SHUTDOWN", "SHUTTING_DOWN"]);

/** Only while it reads stopped: a deploy that keeps it stopped reads Building or Deploying, from its own time. */
function stoppedTime({ deploymentStatus }: AppLiveStatusModel, { desiredState, stoppedAt }: AppLiveFacts["app"]) {
    const stopped = desiredState === "STOPPED" && STOPPED_WORDS.has(deploymentStatus);
    return stopped && stoppedAt ? stoppedAt.toISOString() : null;
}

/**
 * Every App answers on no port and fails its Health Check for a moment as it starts, so such a reason counts only once
 * it outlasted the start grace and the Start period, as the rollout's warnings and the Alerts do
 * (`rollout-decide.utils.ts`). Any other reason, such as a crash, is told at once: its container's start time resets
 * at every restart, so a grace would hide a crash loop's reason for good.
 */
function tellsWhy({ ready, phase, message, startedAt }: LiveReplica, startPeriodSeconds: number, now: Date) {
    if (ready || !message) return false;
    if (!startedAt || !clearsAsItStarts(phase, message)) return true;
    return now.getTime() - startedAt.getTime() >= START_GRACE_MS + startPeriodSeconds * 1000;
}

function runningStatus({ app, rollout, serving, replicas, now }: AppLiveFacts): AppLiveStatusModel {
    const { desiredState, stoppedAt: _stoppedAt, keepsData, startPeriodSeconds, ...identity } = app;
    if (!rollout) return { ...identity, deploymentStatus: "SHUTDOWN", hasDeployment: false, notReadyReason: null };
    // A failed rollout's count never ran: the Replicas of the last accepted one serve on, at its count.
    const basis = rollout.endedAt && !rollout.acceptedAt && serving ? serving : rollout;
    const wanted = desiredState === "STOPPED" ? 0 : basis.replicas;
    const live = replicas.filter(({ desiredState: desired, phase }) => desired !== "STOP" && !GONE.has(phase));
    const counted = countedReplicas(live, wanted, basis.id);
    const answering = counted.filter(({ server }) => server.reach === "CONNECTED");
    const away = counted.find(({ server }) => server.reach !== "CONNECTED");
    const ready = counted.filter(isServing).length;
    const notReady =
        ready < wanted ? answering.find((replica) => tellsWhy(replica, startPeriodSeconds, now)) : undefined;
    return {
        ...identity,
        deploymentStatus: runningWord(rollout, wanted, ready, live.length, !!away),
        replicas: wanted,
        readyReplicas: ready,
        placement: counted.map(placementOf),
        notReadyReason: notReady?.message ?? null,
        serverReason: away && ready < wanted ? awayWords(away.server, keepsData) : null,
        errorMessage: null,
        hasDeployment: true,
        deploymentId: rollout.deploymentId,
        deploymentStartedAt: startedAtOf(rollout).toISOString(),
        confirming: confirming(rollout, counted, wanted),
    };
}

/**
 * Every Replica of an open rollout is ready, and it waits for them to stay ready for its minimum ready time before it
 * is done (`rollout-decide.utils.ts` `isAvailable`).
 */
function confirming(rollout: LatestRollout, counted: LiveReplica[], wanted: number) {
    if (rollout.acceptedAt || rollout.endedAt || rollout.minReadySeconds === 0 || wanted === 0) return false;
    return counted.filter((replica) => replica.rolloutId === rollout.id && isServing(replica)).length >= wanted;
}

/**
 * A Start or a restart rolls out a Deployment that ran before: while that runs, its clock counts from when someone
 * pressed it, not from the deploy; otherwise the App reads as deployed when its Deployment was.
 */
function startedAtOf(rollout: LatestRollout) {
    const rerun = !rollout.acceptedAt && !rollout.endedAt && rollout.deployment._count.rollouts > 1;
    return rerun ? rollout.startedAt : rollout.deployment.createdAt;
}

function placementOf({ id, server, desiredState, phase, ready }: LiveReplica): ReplicaPlacement {
    return {
        replicaId: id,
        serverName: server.name,
        phase,
        ready,
        draining: desiredState === "DRAIN",
        serverReach: server.reach,
    };
}

/**
 * A stopped App is shutting down while a Replica still runs; a rollout under way is deploying; an App with a ready
 * Replica runs; one whose accepted version has none left has failed, unless one may still run on a Server that
 * doesn't answer.
 */
function runningWord(rollout: LatestRollout, wanted: number, ready: number, live: number, away: boolean) {
    if (wanted === 0) return live > 0 ? "SHUTTING_DOWN" : "SHUTDOWN";
    if (!rollout.acceptedAt && !rollout.endedAt) return "DEPLOYING";
    if (ready > 0) return "DEPLOYED";
    return away ? "UNKNOWN" : "ERROR";
}

/**
 * What brings a Replica on a lost Server back: an App without Volumes starts elsewhere by itself, one with Volumes
 * waits for Restore on another Server, offered once the loss is confirmed (invariant 41), or for its Server.
 */
function awayWords(server: ReplicaServer, keepsData: boolean) {
    const { name } = server;
    if (server.reach === "UNREACHABLE")
        return `${name} can't be reached, so Fastploy can't tell whether the Replica there runs.`;
    const lost = `${name} was lost, so the Replica there serves nothing.`;
    if (!keepsData)
        return `${lost} Fastploy starts it on another Server once one has room, or it runs again once ${name} is back.`;
    if (server.lossConfirmed)
        return `${lost} Restore on another Server starts the App elsewhere from its latest Backups, or it runs again once ${name} is back.`;
    return `${lost} It runs again once ${name} is back; Restore on another Server is offered once Fastploy confirms ${name} is gone.`;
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

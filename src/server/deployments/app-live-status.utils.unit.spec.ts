import { type AppLiveFacts, appLiveStatus, type LiveReplica, type ReplicaServer } from "./app-live-status.utils";

const app = {
    appId: "app-1",
    appName: "web",
    projectId: "project-1",
    projectName: "Shop",
    environmentId: "env-1",
    desiredState: "RUNNING",
    stoppedAt: null,
    keepsData: false,
    startPeriodSeconds: 0,
};
const deployedAt = new Date("2026-12-01T10:00:00Z");
const rollout = {
    id: "ro-1",
    deploymentId: "dep-1",
    replicas: 2,
    minReadySeconds: 10,
    acceptedAt: new Date("2026-12-01T10:01:00Z"),
    endedAt: new Date("2026-12-01T10:02:00Z"),
    startedAt: deployedAt,
    deployment: { createdAt: deployedAt, _count: { rollouts: 1 } },
};
const connected: ReplicaServer = { name: "node-1", reach: "CONNECTED", lossConfirmed: false };
const NOW = new Date("2026-12-01T12:00:00Z");
const ready: LiveReplica = {
    id: "r-1",
    desiredState: "RUN",
    phase: "RUNNING",
    ready: true,
    message: null,
    startedAt: new Date("2026-12-01T10:00:00Z"),
    rolloutId: "ro-1",
    replacesId: null,
    server: connected,
};
const placed = {
    replicaId: "r-1",
    serverName: "node-1",
    phase: "RUNNING",
    ready: true,
    draining: false,
    serverReach: "CONNECTED",
};
const on = (server: Partial<ReplicaServer>): LiveReplica => ({ ...ready, server: { ...connected, ...server } });
const crashing: LiveReplica = {
    ...ready,
    phase: "BACKOFF",
    ready: false,
    message: "The container exited with code 1; it starts again in 40s.",
};

const facts = (overrides: Partial<AppLiveFacts> = {}): AppLiveFacts => ({
    app,
    computeStatus: "READY",
    rollout,
    replicas: [ready, ready],
    now: NOW,
    ...overrides,
});
const request = (status: string, createdAt = new Date("2026-12-01T11:00:00Z")) => ({
    id: "dep-2",
    status,
    errorMessage: status === "ERROR" ? "The image can't be downloaded." : null,
    createdAt,
    buildJobName: "build-app-1",
});

describe("appLiveStatus", () => {
    it("reads a running App from its rollout and ready Replicas", () => {
        expect(appLiveStatus(facts())).toEqual({
            appId: "app-1",
            appName: "web",
            projectId: "project-1",
            projectName: "Shop",
            environmentId: "env-1",
            deploymentStatus: "DEPLOYED",
            replicas: 2,
            readyReplicas: 2,
            placement: [placed, placed],
            notReadyReason: null,
            serverReason: null,
            errorMessage: null,
            hasDeployment: true,
            deploymentId: "dep-1",
            deploymentStartedAt: deployedAt.toISOString(),
            confirming: false,
            stoppedAt: null,
        });
    });

    it("keeps a partly ready App running, with why the others are not ready", () => {
        const status = appLiveStatus(facts({ replicas: [ready, crashing] }));
        expect(status).toMatchObject({ deploymentStatus: "DEPLOYED", replicas: 2, readyReplicas: 1 });
        expect(status.notReadyReason).toBe(crashing.message);
    });

    it("says why a starting Replica is not ready only once it outlasted the start grace and the Start period", () => {
        const starting = (secondsAgo: number): LiveReplica => ({
            ...ready,
            ready: false,
            startedAt: new Date(NOW.getTime() - secondsAgo * 1000),
            message:
                "The readiness check fails: nothing answers on port 3000 (dial tcp 127.0.0.1:3000: connect: connection refused); the container listens on no TCP port",
        });
        expect(appLiveStatus(facts({ replicas: [ready, starting(10)] })).notReadyReason).toBeNull();
        expect(appLiveStatus(facts({ replicas: [ready, starting(31)] })).notReadyReason).toBe(starting(31).message);
        const slow = { ...app, startPeriodSeconds: 60 };
        expect(appLiveStatus(facts({ app: slow, replicas: [ready, starting(31)] })).notReadyReason).toBeNull();
        expect(appLiveStatus(facts({ app: slow, replicas: [ready, starting(91)] })).notReadyReason).toBe(
            starting(91).message,
        );
    });

    it("says at once why a crashing Replica is not ready, however long its Start period and however recent its start", () => {
        const slow = { ...app, startPeriodSeconds: 300 };
        const looping = { ...crashing, startedAt: new Date(NOW.getTime() - 2_000) };
        expect(appLiveStatus(facts({ app: slow, replicas: [ready, looping] })).notReadyReason).toBe(crashing.message);
        // An HTTP answer is the App's own, not a moment of its start.
        const missing: LiveReplica = {
            ...ready,
            ready: false,
            startedAt: new Date(NOW.getTime() - 2_000),
            message: "The readiness check fails: GET /health on port 3000 answered 404: Not Found",
        };
        expect(appLiveStatus(facts({ app: slow, replicas: [ready, missing] })).notReadyReason).toBe(missing.message);
    });

    it("reads an App on a Compute that can't be reached as Unknown, never Failed", () => {
        const status = appLiveStatus(facts({ computeStatus: "UNREACHABLE", replicas: [], latest: request("ERROR") }));
        expect(status.deploymentStatus).toBe("UNKNOWN");
        expect(status.errorMessage).toBeNull();
        expect(status.hasDeployment).toBe(true);
    });

    it("fails an accepted version with no ready Replica left", () => {
        expect(appLiveStatus(facts({ replicas: [crashing] })).deploymentStatus).toBe("ERROR");
    });

    it.each(["UPGRADING", "RESTORING", "MOVING"] as const)(
        "reads an App that work on its Volume stopped as %s, never Failed",
        (holdingWork) => {
            const stopping = { ...ready, desiredState: "STOP", ready: false, message: "Stopped by Fastploy." };
            const status = appLiveStatus(facts({ holdingWork, replicas: [stopping], latest: request("ERROR") }));
            expect(status).toMatchObject({ deploymentStatus: holdingWork, errorMessage: null, notReadyReason: null });
        },
    );

    it("leaves an App held by no work on its Volume as its Replicas say", () => {
        expect(appLiveStatus(facts({ replicas: [] })).deploymentStatus).toBe("ERROR");
    });

    it("counts neither stopped, lost nor draining Replicas, nor more ready ones than the App runs", () => {
        const replicas: LiveReplica[] = [
            ready,
            ready,
            ready,
            { ...ready, desiredState: "DRAIN" },
            { ...ready, phase: "LOST" },
            { ...ready, desiredState: "STOP" },
        ];
        const status = appLiveStatus(facts({ replicas }));
        expect(status).toMatchObject({ readyReplicas: 2, replicas: 2 });
        // The list it sends with the count holds what the count counts from.
        expect(status.placement).toEqual([placed, placed]);
    });

    it("lists the Replicas it counts throughout a rollout, so the list and the count always agree", () => {
        const replica = (id: string, rolloutId: string, patch: Partial<LiveReplica> = {}): LiveReplica => ({
            ...ready,
            id,
            rolloutId,
            ...patch,
        });
        const opened: AppLiveFacts["rollout"] = { ...rollout, id: "ro-2", acceptedAt: null, endedAt: null };
        const agree = (replicas: LiveReplica[], open = opened) => {
            const status = appLiveStatus(facts({ rollout: open, replicas }));
            const listedReady = (status.placement ?? []).filter(({ ready }) => ready).length;
            expect(listedReady).toBe(status.readyReplicas);
            return { ready: status.readyReplicas, listed: status.placement?.map(({ replicaId }) => replicaId) };
        };
        const starting = { ready: false, phase: "STARTING" };

        // Scaled to two: the old Replica serves while two new ones start.
        expect(agree([replica("old", "ro-1"), replica("a", "ro-2", starting), replica("b", "ro-2", starting)])).toEqual(
            { ready: 1, listed: ["old", "a", "b"] },
        );
        // Both new ones are ready before the old one drains: the old one gives way.
        expect(agree([replica("old", "ro-1"), replica("a", "ro-2"), replica("b", "ro-2")])).toEqual({
            ready: 2,
            listed: ["a", "b"],
        });
        // Scaled back to one: one old Replica drains at once, the other serves while the new one starts, then gives way.
        const one = { ...rollout, id: "ro-2", replicas: 1, acceptedAt: null, endedAt: null };
        const draining = replica("old-2", "ro-1", { desiredState: "DRAIN" });
        expect(agree([replica("old-1", "ro-1"), draining, replica("a", "ro-2", starting)], one)).toEqual({
            ready: 1,
            listed: ["old-1", "a"],
        });
        expect(agree([replica("old-1", "ro-1"), draining, replica("a", "ro-2")], one)).toEqual({
            ready: 1,
            listed: ["a"],
        });
        // A Replica that yielded to a higher priority class was told to stop.
        const yielded = replica("y", "ro-1", { desiredState: "STOP", phase: "RUNNING" });
        expect(agree([replica("a", "ro-1"), yielded], { ...rollout, replicas: 2 })).toEqual({
            ready: 1,
            listed: ["a"],
        });
        // A Replica moved to another Server counts once that one no longer serves.
        const moving = replica("m", "ro-1", { replacesId: "a" });
        expect(agree([replica("a", "ro-1"), moving, replica("b", "ro-1")], rollout)).toEqual({
            ready: 2,
            listed: ["a", "b"],
        });
        expect(agree([replica("a", "ro-1", { desiredState: "DRAIN" }), moving, replica("b", "ro-1")], rollout)).toEqual(
            { ready: 2, listed: ["m", "b"] },
        );
    });

    it("counts a Start's Deploying clock from when it was pressed, and dates the App from its deploy once it runs", () => {
        const pressed = new Date("2026-12-01T11:59:00Z");
        const rerun = {
            ...rollout,
            startedAt: pressed,
            deployment: { createdAt: deployedAt, _count: { rollouts: 2 } },
        };
        const starting = appLiveStatus(facts({ rollout: { ...rerun, acceptedAt: null, endedAt: null }, replicas: [] }));
        expect(starting).toMatchObject({ deploymentStatus: "DEPLOYING", deploymentStartedAt: pressed.toISOString() });
        expect(appLiveStatus(facts({ rollout: rerun })).deploymentStartedAt).toBe(deployedAt.toISOString());
        // A deploy's first rollout counts from the deploy, its build included.
        const first = { ...rollout, startedAt: pressed, acceptedAt: null, endedAt: null };
        expect(appLiveStatus(facts({ rollout: first })).deploymentStartedAt).toBe(deployedAt.toISOString());
    });

    it("deploys while its rollout is under way", () => {
        const open = { ...rollout, acceptedAt: null, endedAt: null };
        expect(appLiveStatus(facts({ rollout: open, replicas: [] })).deploymentStatus).toBe("DEPLOYING");
    });

    it("shuts a stopped App down while a Replica still runs, then reads it stopped since it was stopped", () => {
        const stoppedAt = new Date("2026-12-01T11:58:00Z");
        const stopped = { ...app, desiredState: "STOPPED", stoppedAt };
        expect(appLiveStatus(facts({ app: stopped }))).toMatchObject({
            deploymentStatus: "SHUTTING_DOWN",
            replicas: 0,
            stoppedAt: stoppedAt.toISOString(),
        });
        expect(appLiveStatus(facts({ app: stopped, replicas: [] }))).toMatchObject({
            deploymentStatus: "SHUTDOWN",
            replicas: 0,
            hasDeployment: true,
            deploymentStartedAt: deployedAt.toISOString(),
            stoppedAt: stoppedAt.toISOString(),
        });
        // Started again: the time it was stopped no longer stands.
        expect(appLiveStatus(facts({ app: { ...stopped, desiredState: "RUNNING" } })).stoppedAt).toBeNull();
        // A running App scaled to no Replica is not stopped, whatever time a column still holds.
        const none = appLiveStatus(
            facts({ app: { ...stopped, desiredState: "RUNNING" }, rollout: { ...rollout, replicas: 0 } }),
        );
        expect(none.stoppedAt).toBeNull();
        // A deploy that keeps it stopped reads Building or Deploying from its own time, not from the Stop.
        for (const status of ["BUILDING", "DEPLOYING", "ERROR"]) {
            const deploying = appLiveStatus(facts({ app: stopped, replicas: [], latest: request(status) }));
            expect(deploying).toMatchObject({ deploymentStatus: status, stoppedAt: null });
        }
    });

    it("says a rollout whose Replicas are all ready checks they stay up, until it is accepted", () => {
        const open = { ...rollout, id: "ro-2", acceptedAt: null, endedAt: null };
        const mine = (patch: Partial<LiveReplica> = {}): LiveReplica => ({ ...ready, rolloutId: "ro-2", ...patch });
        expect(appLiveStatus(facts({ rollout: open, replicas: [mine(), mine()] }))).toMatchObject({
            deploymentStatus: "DEPLOYING",
            readyReplicas: 2,
            confirming: true,
        });
        // One still starting, or the old version's Replicas serving while the new ones start: not yet.
        const starting = mine({ ready: false, phase: "STARTING" });
        expect(appLiveStatus(facts({ rollout: open, replicas: [mine(), starting] })).confirming).toBe(false);
        expect(appLiveStatus(facts({ rollout: open, replicas: [ready, ready, starting] })).confirming).toBe(false);
        // A Health Check proves readiness at once, and an accepted rollout checks nothing.
        const checked = { ...open, minReadySeconds: 0 };
        expect(appLiveStatus(facts({ rollout: checked, replicas: [mine(), mine()] })).confirming).toBe(false);
        expect(appLiveStatus(facts({ replicas: [mine(), mine()] })).confirming).toBe(false);
    });

    it("counts and lists a failed rollout's App at the count of the rollout whose Replicas serve", () => {
        // Two served; a deploy to one failed at its deadline, and the two serve on.
        const failed = { ...rollout, id: "ro-2", replicas: 1, acceptedAt: null };
        const status = appLiveStatus(facts({ rollout: failed, serving: { id: "ro-1", replicas: 2 } }));
        expect(status).toMatchObject({ replicas: 2, readyReplicas: 2 });
        expect(status.placement).toHaveLength(2);
        // Without one that served, the failed one's count stands.
        expect(appLiveStatus(facts({ rollout: failed }))).toMatchObject({ replicas: 1, readyReplicas: 1 });
    });

    it("reads an App that never rolled out as not deployed, or queued while its first Deployment waits", () => {
        expect(appLiveStatus(facts({ rollout: undefined, replicas: [] }))).toMatchObject({
            deploymentStatus: "SHUTDOWN",
            hasDeployment: false,
        });
        expect(appLiveStatus(facts({ rollout: undefined, replicas: [], latest: request("PENDING") }))).toMatchObject({
            deploymentStatus: "PENDING",
            deploymentId: "dep-2",
            hasDeployment: false,
        });
        // A queued request behind a running version leaves it running.
        expect(appLiveStatus(facts({ latest: request("PENDING") })).deploymentStatus).toBe("DEPLOYED");
    });

    it("shows the latest request building or rolling out over what runs", () => {
        expect(appLiveStatus(facts({ latest: request("BUILDING") }))).toMatchObject({
            deploymentStatus: "BUILDING",
            deploymentId: "dep-2",
            buildJobName: "build-app-1",
            readyReplicas: 2,
        });
        expect(appLiveStatus(facts({ latest: request("DEPLOYING") }))).toMatchObject({
            deploymentStatus: "DEPLOYING",
            deploymentId: "dep-2",
        });
        expect(appLiveStatus(facts({ latest: request("SUPERSEDED") })).deploymentStatus).toBe("DEPLOYED");
    });

    it("shows a failed request with its reason unless what runs came from a newer Deployment", () => {
        expect(appLiveStatus(facts({ latest: request("ERROR") }))).toMatchObject({
            deploymentStatus: "ERROR",
            errorMessage: "The image can't be downloaded.",
            deploymentId: "dep-2",
        });
        const older = request("ERROR", new Date("2026-11-30T00:00:00Z"));
        expect(appLiveStatus(facts({ latest: older })).deploymentStatus).toBe("DEPLOYED");
    });

    it("fails with its reason a rollout that failed, while the previous version still serves", () => {
        const failed = { ...rollout, acceptedAt: null };
        const latest = { ...request("ERROR"), id: "dep-1" };
        expect(appLiveStatus(facts({ rollout: failed, latest }))).toMatchObject({
            deploymentStatus: "ERROR",
            errorMessage: "The image can't be downloaded.",
            readyReplicas: 2,
        });
        expect(appLiveStatus(facts({ latest: { ...latest, status: "APPLIED" } })).deploymentStatus).toBe("DEPLOYED");
    });

    it("counts no Replica on a Server that was lost or can't be reached as ready, and says which Server", () => {
        const lost = appLiveStatus(facts({ replicas: [ready, on({ name: "node-2", reach: "LOST" })] }));
        expect(lost).toMatchObject({ deploymentStatus: "DEPLOYED", replicas: 2, readyReplicas: 1 });
        expect(lost.serverReason).toBe(
            "node-2 was lost, so the Replica there serves nothing. Fastploy starts it on another Server once one has room, or it runs again once node-2 is back.",
        );
        const away = appLiveStatus(facts({ replicas: [ready, on({ name: "node-2", reach: "UNREACHABLE" })] }));
        expect(away).toMatchObject({ deploymentStatus: "DEPLOYED", replicas: 2, readyReplicas: 1 });
        expect(away.serverReason).toBe(
            "node-2 can't be reached, so Fastploy can't tell whether the Replica there runs.",
        );
    });

    it("reads an App whose only Replica is on a lost Server as Unknown, never Failed", () => {
        const one = { ...rollout, replicas: 1 };
        const database = { ...app, keepsData: true };
        const confirmed = appLiveStatus(
            facts({ app: database, rollout: one, replicas: [on({ reach: "LOST", lossConfirmed: true })] }),
        );
        expect(confirmed).toMatchObject({ deploymentStatus: "UNKNOWN", replicas: 1, readyReplicas: 0 });
        expect(confirmed.serverReason).toBe(
            "node-1 was lost, so the Replica there serves nothing. Restore on another Server starts the App elsewhere from its latest Backups, or it runs again once node-1 is back.",
        );
        const waiting = appLiveStatus(facts({ app: database, rollout: one, replicas: [on({ reach: "LOST" })] }));
        expect(waiting.deploymentStatus).toBe("UNKNOWN");
        expect(waiting.serverReason).toBe(
            "node-1 was lost, so the Replica there serves nothing. It runs again once node-1 is back; Restore on another Server is offered once Fastploy confirms node-1 is gone.",
        );
    });

    it("reads an App whose ready Replicas are all on Servers that can't be reached as Unknown, never Failed", () => {
        const away = on({ reach: "UNREACHABLE" });
        expect(appLiveStatus(facts({ replicas: [away, away] }))).toMatchObject({
            deploymentStatus: "UNKNOWN",
            readyReplicas: 0,
            serverReason: "node-1 can't be reached, so Fastploy can't tell whether the Replica there runs.",
        });
        // A Replica that crashes on a connected Server still fails the App once none is ready.
        expect(appLiveStatus(facts({ replicas: [crashing, crashing] }))).toMatchObject({
            deploymentStatus: "ERROR",
            serverReason: null,
        });
    });
});

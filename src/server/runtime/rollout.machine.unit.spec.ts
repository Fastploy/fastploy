import { isWait, type MachineFacts, type MachineReplica, step } from "./rollout.machine";

const NOW = new Date("2026-12-07T12:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);

function replica(id: string, rolloutId: string, patch: Partial<MachineReplica> = {}): MachineReplica {
    return {
        id,
        rolloutId,
        serverId: "s1",
        desiredState: "RUN",
        phase: "RUNNING",
        ready: true,
        restarts: 0,
        startedAt: ago(70),
        readySince: ago(60),
        lastExitCode: null,
        lastExitOomKilled: null,
        lastExitAt: null,
        lastExitOutput: null,
        message: null,
        createdAt: ago(80),
        drainingAt: null,
        proven: rolloutId === "old",
        ...patch,
    };
}

function facts(
    replicas: MachineReplica[],
    patch: Partial<MachineFacts["rollout"]> = {},
    more: Partial<MachineFacts> = {},
) {
    return {
        now: NOW,
        open: true,
        rollout: {
            id: "new",
            strategy: "ROLLING",
            replicas: 2,
            drainSeconds: 5,
            minReadySeconds: 0,
            progressDeadlineSeconds: 300,
            startedAt: ago(120),
            acceptedAt: null,
            image: "web:1",
            built: false,
            memoryLimitBytes: null,
            startup: null,
            readiness: { http: { path: "/", port: 3000 } },
            ...patch,
        },
        replicas,
        servers: [{ id: "s1", name: "server-1", heartbeatAt: ago(5), runtimeHealthy: true }],
        pendingServerIds: [],
        ...more,
    } satisfies MachineFacts;
}

const oldPair = () => [replica("o1", "old"), replica("o2", "old")];
const starting = (id: string) =>
    replica(id, "new", { phase: "STARTING", ready: false, readySince: null, createdAt: ago(10) });

describe("step: ROLLING, a surge of one and nothing unavailable", () => {
    it("starts one new Replica beside the old ones first", () => {
        expect(step(facts(oldPair()))).toMatchObject({ place: 1, drain: [], stop: [], accept: false });
    });

    it("starts nothing more while the new Replica is not available, and drains nothing", () => {
        const next = step(facts([...oldPair(), starting("n1")]));
        expect(isWait(next)).toBe(true);
    });

    it("takes an old Replica out of rotation once a new one is available, and starts the next", () => {
        const next = step(facts([...oldPair(), replica("n1", "new")]));
        expect(next).toMatchObject({ drain: ["o1"], place: 1, stop: [], accept: false, finish: false });
    });

    it("stops a drained Replica once the drain time passed, never before", () => {
        const draining = (seconds: number) => replica("o1", "old", { desiredState: "DRAIN", drainingAt: ago(seconds) });
        const early = step(facts([draining(2), replica("o2", "old"), replica("n1", "new"), starting("n2")]));
        expect(early.stop).toEqual([]);
        const late = step(facts([draining(6), replica("o2", "old"), replica("n1", "new"), starting("n2")]));
        expect(late.stop).toEqual(["o1"]);
    });

    it("accepts once every new Replica is available and drains the last old one; finishes once it stopped", () => {
        const accepted = step(facts([replica("o2", "old"), replica("n1", "new"), replica("n2", "new")]));
        expect(accepted).toMatchObject({ accept: true, drain: ["o2"], place: 0, finish: false });
        const draining = replica("o2", "old", { desiredState: "DRAIN", drainingAt: ago(10) });
        const done = step(facts([draining, replica("n1", "new"), replica("n2", "new")], { acceptedAt: ago(10) }));
        expect(done).toMatchObject({ stop: ["o2"], finish: true, accept: false });
    });

    it("never counts a Replica available on a stale report", () => {
        const stale = facts(
            [...oldPair(), replica("n1", "new")],
            {},
            {
                servers: [{ id: "s1", name: "server-1", heartbeatAt: ago(31), runtimeHealthy: true }],
            },
        );
        expect(step(stale).drain).toEqual([]);
    });

    it("a first deploy starts its Replicas one after another and finishes with nothing to stop", () => {
        expect(step(facts([])).place).toBe(2);
        const done = step(facts([replica("n1", "new"), replica("n2", "new")]));
        expect(done).toMatchObject({ accept: true, finish: true, stop: [], drain: [] });
    });

    it("a stopped App's rollout stops the old Replicas and runs none", () => {
        const next = step(facts(oldPair(), { replicas: 0 }));
        expect(next).toMatchObject({ accept: true, drain: ["o1", "o2"], place: 0 });
    });
});

describe("step: supersede, failures and waits", () => {
    it("stops Replicas of a version that never served at once, keeping a ready one serving", () => {
        const never = replica("x1", "older", { phase: "BACKOFF", ready: false, proven: false });
        const readyOne = replica("x2", "older", { proven: false });
        const next = step(facts([never, readyOne]));
        expect(next.stop).toEqual(["x1"]);
        expect(next.place).toBe(2);
    });

    it("fails on a crashing new version, stopping its Replicas and keeping the old ones", () => {
        const crashing = replica("n1", "new", {
            phase: "BACKOFF",
            ready: false,
            restarts: 3,
            lastExitCode: 1,
            lastExitAt: ago(5),
            lastExitOomKilled: false,
            message: "The container exited with code 1; it starts again in 40s.",
        });
        const next = step(facts([...oldPair(), crashing]));
        expect(next.fail).toMatchObject({ failed: true, stopped: true, image: false });
        expect(next.stop).toEqual(["n1"]);
        expect(next.drain).toEqual([]);
    });

    it("fails at the progress deadline, counted from the last Replica it started", () => {
        const slow = replica("n1", "new", { phase: "RUNNING", ready: false, readySince: null, createdAt: ago(200) });
        expect(step(facts([...oldPair(), slow], { startedAt: ago(400) })).fail).toBeUndefined();
        const stuck = { ...slow, createdAt: ago(301) };
        expect(step(facts([...oldPair(), stuck], { startedAt: ago(400) })).fail).toMatchObject({
            failed: true,
            stopped: false,
        });
    });

    it("decides nothing on a Server that has not applied its document, except stopping what never served", () => {
        const never = replica("x1", "older", { ready: false, proven: false });
        const next = step(facts([...oldPair(), never, replica("n1", "new")], {}, { pendingServerIds: ["s1"] }));
        expect(next).toMatchObject({ stop: ["x1"], drain: [], place: 0, accept: false });
    });

    it("only ends a rollout whose Deployment was cancelled or replaced", () => {
        expect(step(facts(oldPair(), {}, { open: false }))).toMatchObject({ end: true, stop: [], place: 0 });
    });
});

describe("step: RECREATE, for an App with an unshared volume", () => {
    const recreate = { strategy: "RECREATE" as const, replicas: 1, drainSeconds: 0 };

    it("stops the old version first and starts nothing while it runs", () => {
        expect(step(facts([replica("o1", "old")], recreate))).toMatchObject({ stop: ["o1"], place: 0 });
        const stopping = replica("o1", "old", { desiredState: "STOP" });
        expect(isWait(step(facts([stopping], recreate)))).toBe(true);
    });

    it("starts the new version once the old container stopped", () => {
        const stopped = replica("o1", "old", { desiredState: "STOP", phase: "STOPPED", ready: false });
        expect(step(facts([stopped], recreate))).toMatchObject({ place: 1, stop: [] });
        const done = step(facts([stopped, replica("n1", "new")], recreate));
        expect(done).toMatchObject({ accept: true, finish: true });
    });
});

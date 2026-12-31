import { isWait, type MachineFacts, type MachineReplica, nextAvailableAt, passDelay, step } from "./rollout.machine";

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
            startupSeconds: 0,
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

    it("keeps both serving Replicas during a deploy that also reduces the count", () => {
        expect(step(facts(oldPair(), { replicas: 1 }))).toMatchObject({ place: 1, drain: [] });
        expect(isWait(step(facts([...oldPair(), starting("n1")], { replicas: 1 })))).toBe(true);
    });

    it.each(["o1", "o2"])("drains %s first when its Server stopped reporting", (id) => {
        const old = oldPair().map((row) => (row.id === id ? { ...row, serverId: "stale" } : row));
        const state = facts([...old, replica("n1", "new")]);
        state.servers.push({ id: "stale", name: "offline", heartbeatAt: ago(200), runtimeHealthy: true });
        expect(step(state).drain).toEqual([id]);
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
        const slow = replica("n1", "new", {
            phase: "RUNNING",
            ready: false,
            readySince: null,
            startedAt: ago(199),
            createdAt: ago(200),
        });
        expect(step(facts([...oldPair(), slow], { startedAt: ago(400) })).fail).toBeUndefined();
        const stuck = { ...slow, startedAt: ago(301), createdAt: ago(302) };
        expect(step(facts([...oldPair(), stuck], { startedAt: ago(400) })).fail).toMatchObject({
            failed: true,
            stopped: false,
        });
    });

    it("never counts the time an image takes to arrive, however slow the Server's link", () => {
        const hours = 3_600;
        const opened = { startedAt: ago(3 * hours) };
        const failing = (patch: Partial<MachineReplica>, more: Partial<MachineFacts> = {}) =>
            step(
                facts(
                    [
                        ...oldPair(),
                        replica("n1", "new", {
                            phase: "PULLING",
                            ready: false,
                            readySince: null,
                            startedAt: null,
                            createdAt: ago(3 * hours),
                            ...patch,
                        }),
                    ],
                    { ...opened, startupSeconds: 120 },
                    more,
                ),
            ).fail !== undefined;

        expect(failing({})).toBe(false);
        // Once it is there, the App gets the whole deadline to start, also when its first run ends early.
        expect(failing({ phase: "STARTING", startedAt: ago(290) })).toBe(false);
        expect(failing({ phase: "STARTING", startedAt: ago(301) })).toBe(true);
        const exited = { phase: "BACKOFF", restarts: 1, lastExitCode: 0 };
        expect(failing({ ...exited, lastExitAt: ago(170) })).toBe(false);
        expect(failing({ ...exited, lastExitAt: ago(181) })).toBe(true);
        // A Replica that keeps restarting makes no progress, and an Agent's clock that runs ahead gives no more time.
        expect(failing({ phase: "STARTING", restarts: 2, startedAt: ago(5) })).toBe(true);
        expect(failing({ phase: "STARTING", startedAt: ago(-hours) })).toBe(false);

        // A pull counts only while its Server says it goes on, and for a day at most.
        const server = { id: "s1", name: "server-1", heartbeatAt: ago(5), runtimeHealthy: true };
        expect(failing({}, { servers: [{ ...server, heartbeatAt: ago(301) }] })).toBe(true);
        expect(failing({}, { servers: [{ ...server, runtimeHealthy: false }] })).toBe(true);
        expect(failing({ createdAt: ago(25 * hours) })).toBe(true);
    });

    it("decides nothing on a Server that has not applied its document, except stopping what never served", () => {
        const never = replica("x1", "older", { ready: false, proven: false });
        const next = step(facts([...oldPair(), never, replica("n1", "new")], {}, { pendingServerIds: ["s1"] }));
        expect(next).toMatchObject({ stop: ["x1"], drain: [], place: 0, accept: false });
    });

    it("waits for a Server a version before still stops on only while that Server reports", () => {
        const stopping = replica("x1", "older", { serverId: "s2", desiredState: "STOP" });
        const placed = (heartbeatAt: Date, left = stopping) => {
            const servers = [
                { id: "s1", name: "server-1", heartbeatAt: ago(5), runtimeHealthy: true },
                { id: "s2", name: "server-2", heartbeatAt, runtimeHealthy: true },
            ];
            return step(facts([...oldPair(), left], {}, { servers, pendingServerIds: ["s2"] })).place;
        };
        expect(placed(ago(5))).toBe(0);
        expect(placed(ago(120))).toBe(1);
        expect(placed(ago(120), { ...stopping, desiredState: "RUN" })).toBe(0);
        expect(placed(ago(120), { ...stopping, rolloutId: "new" })).toBe(0);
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

describe("nextAvailableAt", () => {
    it("names when the first ready Replica outlasts its minimum ready time, and nothing once none waits", () => {
        const window = { minReadySeconds: 10 };
        const justReady = (id: string, seconds: number) => replica(id, "new", { readySince: ago(seconds) });
        expect(nextAvailableAt(facts([justReady("a", 2), justReady("b", 6)], window))).toEqual(
            new Date(NOW.getTime() + 4_000),
        );
        // One already available, one still starting: the starting one's report wakes the next pass.
        expect(nextAvailableAt(facts([justReady("a", 20), starting("b")], window))).toBeUndefined();
        // An old version's Replica, a check that proves readiness, and an accepted rollout wait for nothing.
        expect(nextAvailableAt(facts([replica("o", "old", { readySince: ago(2) })], window))).toBeUndefined();
        expect(nextAvailableAt(facts([justReady("a", 2)]))).toBeUndefined();
        expect(nextAvailableAt(facts([justReady("a", 2)], { ...window, acceptedAt: ago(1) }))).toBeUndefined();
    });
});

describe("passDelay", () => {
    const now = new Date("2026-12-13T12:00:00Z");
    const later = (ms: number) => new Date(now.getTime() + ms);

    it("waits until the pass is due, at most a tick, and not for a time past or unknown", () => {
        expect(passDelay(later(1_200), now)).toBe(1_200);
        // An Agent clock weeks ahead: past what a timer holds, so it would fire at once, again and again.
        expect(passDelay(later(30 * 24 * 3_600_000), now)).toBe(5_000);
        expect(passDelay(later(0), now)).toBeUndefined();
        expect(passDelay(later(-1), now)).toBeUndefined();
        expect(passDelay(new Date(Number.NaN), now)).toBeUndefined();
        expect(passDelay(undefined, now)).toBeUndefined();
    });
});

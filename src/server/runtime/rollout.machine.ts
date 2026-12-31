import {
    decide,
    isAvailable,
    progressedAt,
    type RolloutReplica,
    type RolloutServer,
    type RolloutSpec,
    reportIsFresh,
    type Verdict,
    type Waiting,
} from "./rollout-decide.utils";

/**
 * ROLLING surges one Replica and drains an old one only once a new one is available: nothing is ever unavailable.
 * RECREATE, for an App with an unshared volume, stops the old version first. Replicas of a version that never served
 * stop at once.
 */

export interface MachineReplica extends RolloutReplica {
    rolloutId: string | null;
    drainingAt: Date | null;
    /** Its Replicas served. */
    proven: boolean;
}

interface MachineRollout extends Omit<RolloutSpec, "startedAt" | "replicas"> {
    id: string;
    strategy: "ROLLING" | "RECREATE";
    replicas: number;
    drainSeconds: number;
    startedAt: Date;
    startupSeconds: number;
}

export interface MachineFacts {
    now: Date;
    rollout: MachineRollout;
    /** A cancelled or replaced one only ends. */
    open: boolean;
    replicas: MachineReplica[];
    servers: RolloutServer[];
    /** Nothing is decided on their word. */
    pendingServerIds: string[];
    waiting?: Waiting;
}

/** Empty lists and `place: 0` with no flag set mean: wait for the next report or tick. */
export interface Step {
    stop: string[];
    drain: string[];
    place: number;
    accept: boolean;
    fail?: Extract<Verdict, { failed: true }>;
    finish: boolean;
    end: boolean;
}

const WAIT: Step = { stop: [], drain: [], place: 0, accept: false, finish: false, end: false };

const RUNNING_PHASES = ["STARTING", "RUNNING"];

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const serving = (replica: MachineReplica) => replica.desiredState !== "STOP" && (replica.proven || replica.ready);

/** Progress restarts the deadline, so a rollout of many Replicas is held to it per Replica. */
function verdictOf(facts: MachineFacts, current: MachineReplica[]) {
    const { rollout } = facts;
    const servers = new Map(facts.servers.map((server) => [server.id, server]));
    const progressed = current.map((replica) =>
        progressedAt(replica, servers.get(replica.serverId), facts.now, rollout.startupSeconds),
    );
    const lastProgress = Math.max(rollout.startedAt.getTime(), ...progressed);
    return decide({
        now: facts.now,
        rollout: { ...rollout, startedAt: new Date(lastProgress) },
        replicas: current,
        servers: facts.servers,
        waiting: facts.waiting,
    });
}

/** A Server that went quiet while a version before stopped there holds up no deploy: nothing starts or serves on it. */
function waitsOnServers(facts: MachineFacts) {
    const pending = new Set(facts.pendingServerIds);
    const servers = new Map(facts.servers.map((server) => [server.id, server]));
    return facts.replicas.some(
        ({ serverId, rolloutId, desiredState }) =>
            pending.has(serverId) &&
            (rolloutId === facts.rollout.id ||
                desiredState !== "STOP" ||
                reportIsFresh(servers.get(serverId), facts.now)),
    );
}

function drained(facts: MachineFacts, others: MachineReplica[]) {
    const drainMs = facts.rollout.drainSeconds * 1000;
    return others.filter(
        ({ desiredState, drainingAt }) =>
            desiredState === "DRAIN" && drainingAt && facts.now.getTime() - drainingAt.getTime() >= drainMs,
    );
}

function rolling(facts: MachineFacts, current: MachineReplica[], others: MachineReplica[]) {
    const servers = new Map(facts.servers.map((server) => [server.id, server]));
    const target = facts.rollout.replicas;
    const available = current.filter((replica) => isAvailable(replica, facts, servers)).length;
    const servingNow = (replica: MachineReplica) =>
        Number(replica.ready && reportIsFresh(servers.get(replica.serverId), facts.now));
    const running = others
        .filter(({ desiredState }) => desiredState === "RUN")
        .sort((a, b) => servingNow(a) - servingNow(b) || byId(a, b));
    // A smaller target must not remove the serving version before the first replacement passes its checks.
    const excess = target && !available ? 0 : Math.max(0, running.length + available - target);
    const drain = running.slice(0, excess).map(({ id }) => id);
    const stillServing = running.length - drain.length;
    const room = Math.max(target, stillServing) + 1 - current.length - stillServing;
    const place = Math.max(0, Math.min(target - current.length, room));
    return { drain, place, stop: drained(facts, others).map(({ id }) => id) };
}

/** A Server that stopped reporting cannot run the new version anyway: a volume App runs only on its volume's Server. */
function recreate(facts: MachineFacts, current: MachineReplica[], others: MachineReplica[]) {
    const servers = new Map(facts.servers.map((server) => [server.id, server]));
    const running = others.filter(({ desiredState }) => desiredState !== "STOP");
    const stopping = facts.replicas.some(
        (replica) =>
            replica.rolloutId !== facts.rollout.id &&
            replica.desiredState === "STOP" &&
            RUNNING_PHASES.includes(replica.phase) &&
            reportIsFresh(servers.get(replica.serverId), facts.now),
    );
    const place = running.length > 0 || stopping ? 0 : facts.rollout.replicas - current.length;
    return { drain: [], place: Math.max(0, place), stop: running.map(({ id }) => id) };
}

export function step(facts: MachineFacts): Step {
    if (!facts.open) return { ...WAIT, end: true };
    const { rollout } = facts;
    const mine = facts.replicas.filter(({ rolloutId }) => rolloutId === rollout.id);
    const current = mine.filter(({ desiredState }) => desiredState !== "STOP");
    const others = facts.replicas.filter(
        (replica) => replica.rolloutId !== rollout.id && replica.desiredState !== "STOP",
    );
    // Replicas of a version that never served stop at once: nothing depends on them.
    const superseded = others.filter((replica) => !serving(replica)).map(({ id }) => id);
    const live = others.filter(serving);
    const deadline = rollout.startedAt.getTime() + rollout.progressDeadlineSeconds * 1000;
    if (waitsOnServers(facts) && facts.now.getTime() < deadline) return { ...WAIT, stop: superseded };
    const verdict = verdictOf(facts, mine);
    if (verdict?.failed)
        return { ...WAIT, stop: [...superseded, ...current.map(({ id }) => id)].sort(), fail: verdict };
    const accept = verdict?.failed === false && !rollout.acceptedAt;
    const plan = rollout.strategy === "RECREATE" ? recreate(facts, current, live) : rolling(facts, current, live);
    const stop = [...superseded, ...plan.stop].sort();
    const done = verdict?.failed === false && live.every(({ id }) => stop.includes(id));
    return { stop, drain: plan.drain, place: done ? 0 : plan.place, accept, finish: done, end: false };
}

export const isWait = (step: Step) =>
    step.stop.length === 0 &&
    step.drain.length === 0 &&
    step.place === 0 &&
    !step.accept &&
    !step.fail &&
    !step.finish &&
    !step.end;

/**
 * When the first of the rollout's ready Replicas outlasts its minimum ready time, so the pass that accepts it runs then
 * rather than at the next tick; undefined while none waits for that.
 */
export function nextAvailableAt(facts: MachineFacts): Date | undefined {
    if (facts.rollout.acceptedAt || facts.rollout.minReadySeconds === 0) return undefined;
    const due = facts.replicas
        .filter(({ rolloutId, desiredState, ready, readySince }) => {
            return rolloutId === facts.rollout.id && desiredState !== "STOP" && ready && readySince;
        })
        .map(({ readySince }) => (readySince?.getTime() ?? 0) + facts.rollout.minReadySeconds * 1000)
        .filter((at) => at > facts.now.getTime());
    return due.length > 0 ? new Date(Math.min(...due)) : undefined;
}

/** The worker's tick follows every open rollout this often anyway. */
const TICK_MS = 5_000;

/**
 * How long until the pass `nextAvailableAt` asks for, at most a tick: an Agent clock far ahead would otherwise put it
 * past what a timer holds, which then fires at once, again and again. Undefined when there is nothing to wait for.
 */
export function passDelay(at: Date | undefined, now: Date): number | undefined {
    const delay = (at?.getTime() ?? Number.NaN) - now.getTime();
    if (!(delay > 0)) return undefined;
    return Math.min(delay, TICK_MS);
}

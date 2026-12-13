import {
    bytesWords,
    CANNOT_START_WORDS,
    CHECK_RESULTS,
    type CheckShape,
    checkedByWords,
    checkKillWords,
    checkPathWords,
    deadlineWords,
    exitWords,
    failsCheckWords,
    memoryWords,
    pullWords,
    refusedPortWords,
    serverErrorWords,
    startCommandWords,
    wrongPortWords,
} from "./replica-words.utils";

/**
 * Decided only from first-hand facts: the Replica rows as the Agents report them and each Server's last heartbeat. The
 * corpus in `src/__tests__/fixtures/runtime-rollouts/` holds its verdicts.
 */

export interface RolloutReplica {
    id: string;
    serverId: string;
    /** A Replica being stopped does not count. */
    desiredState: string;
    phase: string;
    ready: boolean;
    restarts: number;
    startedAt: Date | null;
    readySince: Date | null;
    lastExitCode: number | null;
    lastExitOomKilled: boolean | null;
    lastExitAt: Date | null;
    lastExitOutput: string | null;
    message: string | null;
    createdAt: Date;
}

export interface RolloutServer {
    id: string;
    name: string;
    heartbeatAt: Date | null;
    runtimeHealthy: boolean | null;
}

export interface RolloutSpec {
    replicas: number;
    startedAt: Date;
    /** A crash after acceptance never fails it. */
    acceptedAt: Date | null;
    progressDeadlineSeconds: number;
    /** For an App without a readiness check. */
    minReadySeconds: number;
    image: string;
    /** So a missing one is rebuilt rather than checked. */
    built: boolean;
    memoryLimitBytes: number | null;
    startup: CheckShape | null;
    readiness: CheckShape | null;
    /** How long its startup check lets the App start; none without one. */
    startupSeconds?: number;
    /** The Health Check's Start period, during which its failures do not count. */
    startPeriodSeconds?: number;
}

/** Why Replicas wait before they run, as a Volume not made yet or no Server with room: what a deadline then says. */
export type Waiting = { detail: string; terminal: boolean };

export interface RolloutFacts {
    now: Date;
    rollout: RolloutSpec;
    replicas: RolloutReplica[];
    servers: RolloutServer[];
    waiting?: Waiting;
}

/** `stopped` (crashed or out of memory) rolls the App back. */
export type Verdict = { failed: false } | Failure;
type Failure = { failed: true; detail: string; output?: string; image: boolean; stopped: boolean };

export type Problem = {
    kind: "CRASH" | "OUT_OF_MEMORY" | "IMAGE" | "CANNOT_START" | "NOT_READY";
    detail: string;
    terminal: boolean;
    output?: string;
    /** It fails the rollout only at the progress deadline, never by itself. */
    untilDeadline?: true;
    /** Within the App's start, where it may clear by itself: no Alert or warning tells of it yet. */
    early?: true;
};

/** agent/internal/runtime/report.go */
export const HEARTBEAT_MS = 15_000;
/** The Agent waits at most five minutes between starts. */
const RECENT_CRASH_MS = 10 * 60_000;
/** About half a minute of back-off. */
const RESTARTS_BEFORE_FAILING = 2;
/** Grace for what may clear by itself: a slow registry, a start that waits for its sealed files. */
export const START_GRACE_MS = 30_000;
/**
 * An App may open another port first, as a debugger, a metrics endpoint or a sidecar does, and its own one later: a
 * minute, or the startup check's whole allowance.
 */
const OTHER_PORT_GRACE_MS = 60_000;
/** A server error, such as a 503 while the App warms up, may clear: a minute after the Health Check's Start period. */
const SERVER_ERROR_GRACE_MS = 60_000;
const PULL_GRACE_MS = 2 * 60_000;
/** The Agent gives a pull that no longer moves up by itself; this ends one that moves without ever arriving. */
const LONGEST_PULL_MS = 24 * 60 * 60_000;

const PULL = /^the image .+? could not be pulled: ([\s\S]*?)(?:; Fastploy tries again in \S+\.)?$/;
const START_FAILED = /^([\s\S]*?); Fastploy tries again in \S+\.$/;
const EXITED = /; it starts again in \S+\.$/;
const STARTUP_KILL =
    /^The container was stopped because the startup check failed \d+ times in a row: ([\s\S]*?); it starts again in \S+\.$/;
const CHECK_FAILS = /^The (startup|readiness) check fails: ([\s\S]*)$/;

/**
 * A Health Check that gets no answer, on a Replica that runs: what every App says for a moment as it starts, and what
 * `portProblem` holds back until the start grace and the Start period passed. A crash, a pull or an HTTP answer is
 * none of it, and is told at once.
 */
export function clearsAsItStarts(phase: string, message: string | null) {
    const failure = CHECK_FAILS.exec(message ?? "")?.[2];
    return ["STARTING", "RUNNING"].includes(phase) && failure !== undefined && !/answered [45]\d\d/.test(failure);
}
/** The ports the Agent found the container listening on, when the check's port is not among them. */
const LISTENS_ON = /^nothing answers on port \d+ \([\s\S]*\); the container listens on (\d+(?:, \d+)*)$/;
/** An executable the start command names that cannot run: the start command's fault, not the Server's. */
const START_COMMAND = /executable file not found|no such file or directory|permission denied|exec format error/i;

const time = (date: Date | null) => date?.getTime() ?? Number.NaN;

/**
 * A report older than twice the heartbeat, or from a Server whose runtime did not answer, never counts a Replica
 * available.
 */
export function reportIsFresh(server: RolloutServer | undefined, now: Date) {
    if (!server?.heartbeatAt || server.runtimeHealthy === false) return false;
    return now.getTime() - server.heartbeatAt.getTime() <= 2 * HEARTBEAT_MS;
}

/**
 * When a Replica last got closer to running, which its deadline counts from: an image of gigabytes takes hours on a
 * slow link, and its App still gets the whole time to start once it is there. Its Server's heartbeat says the pull
 * goes on. After a first exit, whose run the Agent no longer reports, it is when that run began at the latest.
 */
export function progressedAt(
    replica: Pick<RolloutReplica, "phase" | "message" | "restarts" | "startedAt" | "lastExitAt" | "createdAt">,
    server: RolloutServer | undefined,
    now: Date,
    startupSeconds = 0,
): number {
    const created = replica.createdAt.getTime();
    if (replica.phase === "PULLING" && !replica.startedAt) {
        if (replica.message || !server?.heartbeatAt || server.runtimeHealthy === false) return created;
        return Math.max(created, Math.min(server.heartbeatAt.getTime(), created + LONGEST_PULL_MS));
    }
    const exited = replica.restarts === 1 && replica.lastExitAt ? time(replica.lastExitAt) - startupSeconds * 1000 : 0;
    const started = replica.restarts === 0 && replica.startedAt ? time(replica.startedAt) : exited;
    // The Agent's clock, which may run ahead.
    return Math.max(created, Math.min(started, now.getTime()));
}

export function isAvailable(
    replica: RolloutReplica,
    facts: Pick<RolloutFacts, "now" | "rollout">,
    servers: Map<string, RolloutServer>,
) {
    const since = time(replica.readySince);
    return (
        replica.ready &&
        facts.now.getTime() - since >= facts.rollout.minReadySeconds * 1000 &&
        reportIsFresh(servers.get(replica.serverId), facts.now)
    );
}

function checkResult(error: string, port?: number | string) {
    const status = /answered (\d{3})/.exec(error)?.[1];
    if (status) return CHECK_RESULTS.status(status);
    if (/connection refused/i.test(error)) return CHECK_RESULTS.refused(/on port (\d+)/.exec(error)?.[1] ?? port);
    if (/^no answer within|timeout|deadline exceeded/i.test(error)) return CHECK_RESULTS.noAnswer;
    if (/^(nothing answers on port|GET \S+ on port \d+: )/.test(error)) return CHECK_RESULTS.unreachable;
    const output = /exited with code \d+: ([\s\S]*)$/.exec(error)?.[1]?.trim();
    return output ? CHECK_RESULTS.said(output) : CHECK_RESULTS.commandFailed;
}

const checkPort = (check: CheckShape | null) => check?.http?.port ?? check?.tcp?.port;

/** Terminal by its cause, or after two minutes of trying. */
function pullProblem(replica: RolloutReplica, facts: RolloutFacts, server?: RolloutServer): Problem | undefined {
    const said = PULL.exec(replica.message ?? "")?.[1];
    if (said === undefined || !["PULLING", "BACKOFF"].includes(replica.phase)) return undefined;
    const context = { image: facts.rollout.image, server: server?.name, built: facts.rollout.built };
    const { detail, terminal } = pullWords(said, context, said);
    const age = facts.now.getTime() - replica.createdAt.getTime();
    return { kind: "IMAGE", detail, terminal: terminal || age >= PULL_GRACE_MS };
}

function startProblem(replica: RolloutReplica, facts: RolloutFacts): Problem | undefined {
    const said = START_FAILED.exec(replica.message ?? "")?.[1];
    if (said === undefined || replica.phase !== "BACKOFF" || PULL.test(replica.message ?? "")) return undefined;
    const terminal = facts.now.getTime() - replica.createdAt.getTime() >= START_GRACE_MS;
    if (START_COMMAND.test(said)) return { kind: "CRASH", detail: startCommandWords(said), terminal };
    return { kind: "CANNOT_START", detail: CANNOT_START_WORDS, terminal };
}

/**
 * A Replica that exits once, as when its database was not up yet, may run on. One its startup check stopped spent the
 * App's whole allowance without passing it once, so it fails at once rather than after more allowances.
 */
function crashProblem(replica: RolloutReplica, facts: RolloutFacts): Problem | undefined {
    const backingOff = replica.phase === "BACKOFF" && EXITED.test(replica.message ?? "");
    const recent = facts.now.getTime() - time(replica.lastExitAt) < RECENT_CRASH_MS;
    if (replica.lastExitCode === null || (!backingOff && !(recent && replica.lastExitCode !== 0))) return undefined;
    const startsAfterFirst = replica.restarts - (backingOff ? 1 : 0);
    const terminal = startsAfterFirst >= RESTARTS_BEFORE_FAILING;
    const output = replica.lastExitOutput?.trim() || undefined;
    if (recent && replica.lastExitOomKilled) {
        const limit = facts.rollout.memoryLimitBytes;
        return { kind: "OUT_OF_MEMORY", detail: memoryWords(limit ? bytesWords(limit) : undefined), terminal };
    }
    const killed = STARTUP_KILL.exec(replica.message ?? "")?.[1];
    if (killed === undefined) return { kind: "CRASH", detail: exitWords(replica.lastExitCode), terminal, output };
    const check = facts.rollout.startup;
    const result = checkResult(killed, checkPort(check));
    return {
        kind: "CRASH",
        detail: checkKillWords(checkedByWords(check ?? undefined), true, result),
        terminal: true,
        output,
    };
}

/** The ports a Replica listens on instead of the checked one: an App that serves elsewhere never answers there. */
function otherPorts(failure: string, port: number | string | undefined) {
    const listening = LISTENS_ON.exec(failure)?.[1]?.split(", ");
    if (port === undefined || !listening || listening.includes(String(port))) return undefined;
    return listening;
}

/** How long the Replica's container has run, and whether its Server's report is fresh. */
type Ran = { ms: number; fresh: boolean };

/**
 * A check that keeps answering a client error, such as 404, fails after half a minute. A server error the startup
 * check keeps getting fails a minute after the Start period on a fresh report: the App answers, so it started, and the
 * startup check never passed since, or the Agent would run the readiness check instead. A readiness check that fails
 * after the startup check passed may clear by itself, so it waits for the progress deadline.
 */
function answerProblem(failure: string, starting: boolean, facts: RolloutFacts, ran: Ran): Problem | undefined {
    const answered = /answered ([45]\d\d)/.exec(failure)?.[1];
    const http = (facts.rollout.startup ?? facts.rollout.readiness)?.http;
    if (!answered || !http) return undefined;
    if (answered.startsWith("4"))
        return { kind: "NOT_READY", detail: checkPathWords(http.path, answered), terminal: ran.ms >= START_GRACE_MS };
    if (!starting) return undefined;
    const grace = SERVER_ERROR_GRACE_MS + (facts.rollout.startPeriodSeconds ?? 0) * 1000;
    return { kind: "NOT_READY", detail: serverErrorWords(http.path, answered), terminal: ran.ms >= grace && ran.fresh };
}

/**
 * A Replica that still listens only on other ports on a fresh report fails after its grace: waiting will not make the
 * App serve the checked one. The Agent reports each new reason, so a port the App opened since shows. Every App
 * answers nowhere for a moment as it starts, so none of this is told before the start grace and the Health Check's
 * Start period passed.
 */
function portProblem(failure: string, facts: RolloutFacts, ran: Ran): Problem {
    const port = checkPort(facts.rollout.readiness);
    const elsewhere = otherPorts(failure, port);
    const early = ran.ms < START_GRACE_MS + (facts.rollout.startPeriodSeconds ?? 0) * 1000;
    const told = early ? { early: true as const } : {};
    if (port !== undefined && elsewhere) {
        const grace = Math.max(OTHER_PORT_GRACE_MS, (facts.rollout.startupSeconds ?? 0) * 1000);
        const detail = wrongPortWords(port, elsewhere);
        return { kind: "NOT_READY", detail, terminal: ran.ms >= grace && ran.fresh, ...told };
    }
    const detail =
        port !== undefined && /connection refused/i.test(failure)
            ? refusedPortWords(port)
            : failsCheckWords(checkResult(failure, port));
    return { kind: "NOT_READY", detail, terminal: false, untilDeadline: true, ...told };
}

/**
 * The Agent leaves the startup check's last failure as the message after the check passed, until the readiness check
 * first passes or fails, so a startup failure on a RUNNING Replica is stale and says nothing about it.
 */
function checkProblem(replica: RolloutReplica, facts: RolloutFacts, server?: RolloutServer): Problem | undefined {
    const [, check, failure] = CHECK_FAILS.exec(replica.message ?? "") ?? [];
    if (failure === undefined || replica.ready || !["STARTING", "RUNNING"].includes(replica.phase)) return undefined;
    const starting = check === "startup";
    if (starting && replica.phase !== "STARTING") return undefined;
    const ran = { ms: facts.now.getTime() - time(replica.startedAt), fresh: reportIsFresh(server, facts.now) };
    return answerProblem(failure, starting, facts, ran) ?? portProblem(failure, facts, ran);
}

function problemsOf(replica: RolloutReplica, facts: RolloutFacts, servers: Map<string, RolloutServer>) {
    return [
        pullProblem(replica, facts, servers.get(replica.serverId)),
        startProblem(replica, facts),
        crashProblem(replica, facts),
        checkProblem(replica, facts, servers.get(replica.serverId)),
    ].filter((problem): problem is Problem => problem !== undefined);
}

const isLive = ({ desiredState, phase }: RolloutReplica) =>
    desiredState !== "STOP" && !["STOPPED", "LOST"].includes(phase);

/** The Alerts on Replicas read the same facts a rollout fails on, once a problem outlasted the App's start. */
export function replicaProblems(facts: RolloutFacts): (Problem & { replicaId: string })[] {
    const servers = new Map(facts.servers.map((server) => [server.id, server]));
    return facts.replicas.filter(isLive).flatMap((replica) =>
        problemsOf(replica, facts, servers)
            .filter((problem) => !problem.early)
            .map((problem) => ({ ...problem, replicaId: replica.id })),
    );
}

const failure = (problem: Problem, detail = problem.detail): Failure => ({
    failed: true,
    detail,
    ...(problem.output === undefined ? {} : { output: problem.output }),
    image: problem.kind === "IMAGE",
    stopped: problem.kind === "CRASH" || problem.kind === "OUT_OF_MEMORY",
});

export function decide(facts: RolloutFacts): Verdict | undefined {
    if (facts.rollout.acceptedAt) return { failed: false };
    const servers = new Map(facts.servers.map((server) => [server.id, server]));
    const live = facts.replicas.filter(isLive);
    const ready = live.filter((replica) => isAvailable(replica, facts, servers)).length;
    if (ready >= facts.rollout.replicas) return { failed: false };
    const problems = live.flatMap((replica) => problemsOf(replica, facts, servers));
    const terminal = problems.find((problem) => problem.terminal);
    if (terminal) return failure(terminal);
    if (facts.waiting?.terminal) return { failed: true, detail: facts.waiting.detail, image: false, stopped: false };
    const deadline = facts.rollout.startedAt.getTime() + facts.rollout.progressDeadlineSeconds * 1000;
    if (facts.now.getTime() < deadline) return undefined;
    const minutes = Math.round(facts.rollout.progressDeadlineSeconds / 60);
    const [cause] = problems;
    if (!cause)
        return { failed: true, detail: deadlineWords(minutes, facts.waiting?.detail), image: false, stopped: false };
    return { ...failure(cause, deadlineWords(minutes, cause.detail)), stopped: false };
}

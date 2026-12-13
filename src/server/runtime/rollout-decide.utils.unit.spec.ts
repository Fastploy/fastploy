import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
    decide,
    HEARTBEAT_MS,
    type RolloutFacts,
    type RolloutReplica,
    replicaProblems,
    reportIsFresh,
} from "./rollout-decide.utils";

const SCENARIOS = path.join(process.cwd(), "src/__tests__/fixtures/runtime-rollouts");

/** The corpus keeps times as ISO strings; `decide()` reads Dates. */
const DATES = new Set(["now", "startedAt", "acceptedAt", "readySince", "lastExitAt", "createdAt", "heartbeatAt"]);
const parse = (json: string) =>
    JSON.parse(json, (key, value) => (DATES.has(key) && typeof value === "string" ? new Date(value) : value));

type Frame = { read: string; deployment: string; verdict: unknown; facts: RolloutFacts };
type Scenario = { scenario: string; frames: Frame[] };

const corpus: Scenario[] = readdirSync(SCENARIOS)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => parse(readFileSync(path.join(SCENARIOS, file), "utf8")));

describe("the runtime scenario corpus", () => {
    it("holds all 17 scenarios", () => {
        expect(corpus).toHaveLength(17);
    });

    describe.each(corpus.map((scenario) => [scenario.scenario, scenario] as const))("%s", (_, { frames }) => {
        it.each(frames.map((frame, index) => [index, frame] as const))("decision %i", (_index, frame) => {
            expect(decide(frame.facts) ?? null).toEqual(frame.verdict);
        });
    });
});

const NOW = new Date("2026-12-06T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const replica = (overrides: Partial<RolloutReplica> = {}): RolloutReplica => ({
    id: "r-1",
    serverId: "s-1",
    desiredState: "RUN",
    phase: "RUNNING",
    ready: true,
    restarts: 0,
    startedAt: ago(60_000),
    readySince: ago(60_000),
    lastExitCode: null,
    lastExitOomKilled: null,
    lastExitAt: null,
    lastExitOutput: null,
    message: null,
    createdAt: ago(70_000),
    ...overrides,
});

const facts = (replicas: RolloutReplica[], rollout: Partial<RolloutFacts["rollout"]> = {}): RolloutFacts => ({
    now: NOW,
    rollout: {
        replicas: 1,
        startedAt: ago(70_000),
        acceptedAt: null,
        progressDeadlineSeconds: 300,
        minReadySeconds: 10,
        image: "ghcr.io/acme/web:1",
        built: false,
        memoryLimitBytes: null,
        startup: null,
        readiness: null,
        ...rollout,
    },
    replicas,
    servers: [{ id: "s-1", name: "server-1", heartbeatAt: ago(5_000), runtimeHealthy: true }],
});

describe("decide", () => {
    it("never counts a Replica available on a report older than twice the heartbeat, or from a stalled runtime", () => {
        const fresh = facts([replica()]);
        expect(decide(fresh)).toEqual({ failed: false });
        const late = {
            ...fresh,
            servers: [{ ...fresh.servers[0], heartbeatAt: ago(2 * HEARTBEAT_MS + 1) }],
        } as RolloutFacts;
        expect(decide(late)).toBeUndefined();
        const stalled = { ...fresh, servers: [{ ...fresh.servers[0], runtimeHealthy: false }] } as RolloutFacts;
        expect(decide(stalled)).toBeUndefined();
        expect(reportIsFresh(undefined, NOW)).toBe(false);
        expect(
            reportIsFresh({ id: "s", name: "s", heartbeatAt: ago(2 * HEARTBEAT_MS), runtimeHealthy: null }, NOW),
        ).toBe(true);
    });

    it("waits for minReadySeconds, and counts neither a Replica being stopped nor a lost one", () => {
        expect(decide(facts([replica({ readySince: ago(9_000) })]))).toBeUndefined();
        expect(decide(facts([replica({ desiredState: "STOP" })]))).toBeUndefined();
        expect(decide(facts([replica({ phase: "LOST" })]))).toBeUndefined();
        expect(decide(facts([replica()], { replicas: 2 }))).toBeUndefined();
    });

    it("keeps an accepted rollout accepted whatever its Replicas do since", () => {
        const crashed = replica({
            phase: "BACKOFF",
            ready: false,
            restarts: 5,
            lastExitCode: 1,
            lastExitAt: ago(1_000),
        });
        expect(decide(facts([crashed], { acceptedAt: ago(30_000) }))).toEqual({ failed: false });
    });

    it("fails a crash on its third start, by its exit code and with its last output, out of memory with the limit", () => {
        const exited = (restarts: number, phase = "BACKOFF") =>
            replica({
                phase,
                ready: false,
                restarts,
                lastExitCode: 127,
                lastExitAt: ago(1_000),
                lastExitOutput: "sh: web: not found\n",
                lastExitOomKilled: false,
                message: phase === "BACKOFF" ? "The container exited with code 127; it starts again in 20s." : null,
            });
        expect(decide(facts([exited(2)]))).toBeUndefined();
        expect(decide(facts([exited(3)]))).toEqual({
            failed: true,
            detail: "A Replica stopped with exit code 127 and keeps restarting. Its start command was not found. Check the App's start command.",
            output: "sh: web: not found",
            image: false,
            stopped: true,
        });
        expect(decide(facts([exited(2, "STARTING")]))).toMatchObject({ failed: true, stopped: true });
        const oom = { ...exited(3), lastExitOomKilled: true, lastExitCode: 137 };
        expect(decide(facts([oom], { memoryLimitBytes: 512_000_000 }))).toEqual({
            failed: true,
            detail: "A Replica used more than its 512 MB memory limit and was restarted. Raise the App's memory limit or lower its use.",
            image: false,
            stopped: true,
        });
        expect(decide(facts([oom]))).toMatchObject({ detail: expect.stringContaining("Give the App a memory limit") });
        expect(
            decide(facts([replica({ ready: false, restarts: 2, lastExitCode: 0, lastExitAt: ago(20 * 60_000) })])),
        ).toBeUndefined();
    });

    it("names the startup check that stopped a Replica, with what it got back", () => {
        const killed = replica({
            phase: "BACKOFF",
            ready: false,
            restarts: 3,
            lastExitCode: 143,
            lastExitAt: ago(1_000),
            message:
                "The container was stopped because the startup check failed 30 times in a row: GET /health on port 8080 answered 503: down; it starts again in 40s.",
        });
        const startup = { http: { path: "/health", port: 8080 }, tcp: null, command: null };
        expect(decide(facts([killed], { startup }))).toEqual({
            failed: true,
            detail: "A Replica did not pass its Health Check (HTTP /health on port 8080) in time while starting, so it was restarted. Check the Health Check, and how long the App takes to start.\nThe Health Check got HTTP 503.",
            image: false,
            stopped: true,
        });
    });

    it("fails an image that does not exist at once, and one the registry cannot send after two minutes", () => {
        const pulling = (said: string, age = 1_000) =>
            replica({
                phase: "BACKOFF",
                ready: false,
                createdAt: ago(age),
                message: `the image ghcr.io/acme/web@sha256:abc could not be pulled: ${said}; Fastploy tries again in 10s.`,
            });
        expect(decide(facts([pulling("ghcr.io/acme/web:1: not found")]))).toEqual({
            failed: true,
            detail: "The image ghcr.io/acme/web:1 does not exist. Check its name and tag.",
            image: true,
            stopped: false,
        });
        expect(decide(facts([pulling("ghcr.io/acme/web:1: not found")], { built: true }))).toMatchObject({
            detail: "The image Fastploy built for this App is no longer in the Compute's registry. Deploy again to rebuild it.",
        });
        expect(decide(facts([pulling("dial tcp: i/o timeout")]))).toBeUndefined();
        expect(decide(facts([pulling("dial tcp: i/o timeout", 40_000)]))).toBeUndefined();
        expect(decide(facts([pulling("dial tcp: i/o timeout", 3 * 60_000)]))).toMatchObject({
            failed: true,
            detail: "The Server can't reach the registry of ghcr.io/acme/web:1. Check the Server's internet connection, then deploy again.",
            image: true,
        });
        expect(decide(facts([pulling("something odd", 3 * 60_000)]))).toMatchObject({
            detail: "The Server couldn't download the image ghcr.io/acme/web:1. Check that its registry is up, then deploy again.\nsomething odd",
        });
    });

    it("fails a container that cannot start after half a minute, naming the start command when it is at fault", () => {
        const failing = (said: string) =>
            replica({
                phase: "BACKOFF",
                ready: false,
                createdAt: ago(40_000),
                message: `${said}; Fastploy tries again in 10s.`,
            });
        expect(decide(facts([failing("the container could not be made: sealed files missing")]))).toEqual({
            failed: true,
            detail: "A Replica can't start. Deploy again to recreate its variables and files.",
            image: false,
            stopped: false,
        });
        expect(decide(facts([failing('exec: "web": executable file not found in $PATH')]))).toEqual({
            failed: true,
            detail: "A Replica can't run its start command. Check the App's start command.\nexec: \"web\": executable file not found in $PATH",
            image: false,
            stopped: true,
        });
    });

    it("fails a check that keeps answering a client error after half a minute, and waits on any other failure", () => {
        const failing = (message: string, startedAt = ago(40_000)) =>
            replica({ phase: "STARTING", ready: false, readySince: null, startedAt, message });
        const http = { http: { path: "/missing", port: 80 }, tcp: null, command: null };
        const tcp = { http: null, tcp: { port: 8080 }, command: null };
        const notFound = "The startup check fails: GET /missing on port 80 answered 404: Not Found";
        expect(decide(facts([failing(notFound)], { startup: http }))).toEqual({
            failed: true,
            detail: "Health Check on /missing returns 404. Point it at a path that returns OK.",
            image: false,
            stopped: false,
        });
        expect(decide(facts([failing(notFound, ago(10_000))], { startup: http }))).toBeUndefined();
        const refused =
            "The readiness check fails: nothing answers on port 8080 (dial tcp 127.0.0.1:8080: connect: connection refused); the container listens on no TCP port";
        const late = { progressDeadlineSeconds: 60 };
        expect(decide(facts([failing(refused)], { readiness: tcp }))).toBeUndefined();
        expect(decide(facts([failing(refused)], { readiness: tcp, ...late }))).toMatchObject({
            detail: "No Replica accepts connections on port 8080. Check that the App listens on 0.0.0.0:8080, or change its port. The new Replicas did not become ready within 1 minute.",
        });
        const results: [string, string][] = [
            ["no answer within 1s: context deadline exceeded", "The Health Check got no answer in time."],
            ["GET / on port 80: EOF", "The Health Check could not reach the App."],
            [
                "redis-cli exited with code 1: NOAUTH Authentication required.",
                "The Health Check said: NOAUTH Authentication required.",
            ],
            ["redis-cli exited with code 1: ", "The Health Check command failed."],
            ["GET / on port 80 answered 503: busy", "The Health Check got HTTP 503."],
            [
                "nothing answers on port 80 (dial tcp 127.0.0.1:80: connect: connection refused); x",
                "Nothing accepted the connection on port 80.",
            ],
        ];
        for (const [error, words] of results) {
            expect(decide(facts([failing(`The readiness check fails: ${error}`)], late))).toMatchObject({
                detail: `A Replica fails its Health Check. The new Replicas did not become ready within 1 minute.\n${words}`,
            });
        }
    });

    it("fails a server error the startup check keeps getting a minute after its Start period, on a fresh report", () => {
        const startup = { http: { path: "/health", port: 3000 }, tcp: null, command: null };
        const failing = (check: "startup" | "readiness", startedAt: Date) =>
            replica({
                phase: check === "startup" ? "STARTING" : "RUNNING",
                ready: false,
                readySince: null,
                startedAt,
                message: `The ${check} check fails: GET /health on port 3000 answered 500: Internal Server Error`,
            });
        const serverError = {
            failed: true,
            detail: "Health Check on /health returns 500, a server error. Check the App's logs, or give the Health Check a longer Start period if the App needs longer to start.",
            image: false,
            stopped: false,
        };
        expect(decide(facts([failing("startup", ago(59_000))], { startup, readiness: startup }))).toBeUndefined();
        expect(decide(facts([failing("startup", ago(61_000))], { startup, readiness: startup }))).toEqual(serverError);
        // A Start period lets an App that answers 503 while it warms up take that long first.
        const warming = { startup, readiness: startup, startPeriodSeconds: 120 };
        expect(decide(facts([failing("startup", ago(61_000))], warming))).toBeUndefined();
        expect(decide(facts([failing("startup", ago(181_000))], warming))).toEqual(serverError);
        // A report from a Server that went quiet may predate the check passing.
        const stale = facts([failing("startup", ago(61_000))], { startup, readiness: startup });
        stale.servers = [{ ...stale.servers[0], heartbeatAt: ago(2 * HEARTBEAT_MS + 1) }] as RolloutFacts["servers"];
        expect(decide(stale)).toBeUndefined();
        // The readiness check runs once the startup check passed, so the App served: it waits for the deadline.
        expect(decide(facts([failing("readiness", ago(61_000))], { startup, readiness: startup }))).toBeUndefined();
        expect(
            decide(
                facts([failing("readiness", ago(61_000))], {
                    startup,
                    readiness: startup,
                    progressDeadlineSeconds: 60,
                }),
            ),
        ).toMatchObject({
            detail: "A Replica fails its Health Check. The new Replicas did not become ready within 1 minute.\nThe Health Check got HTTP 500.",
        });
    });

    it("never fails on a startup check's answer left as the message after the check passed", () => {
        const check = { http: { path: "/health", port: 3000 }, tcp: null, command: null };
        const passed = (answer: string) =>
            replica({
                phase: "RUNNING",
                ready: false,
                readySince: null,
                startedAt: ago(5 * 60_000),
                message: `The startup check fails: GET /health on port 3000 answered ${answer}`,
            });
        for (const answer of ["500: Internal Server Error", "404: Not Found"])
            expect(decide(facts([passed(answer)], { startup: check, readiness: check }))).toBeUndefined();
        // Nor on the other ports it listened on before it opened the checked one.
        const elsewhere = replica({
            phase: "RUNNING",
            ready: false,
            readySince: null,
            startedAt: ago(5 * 60_000),
            message:
                "The startup check fails: nothing answers on port 3000 (dial tcp 127.0.0.1:3000: connect: connection refused); the container listens on 9229",
        });
        expect(decide(facts([elsewhere], { startup: check, readiness: check }))).toBeUndefined();
    });

    it("fails a Replica its startup check stopped at its first stop, naming the check and what it got back", () => {
        const startup = { http: null, tcp: { port: 3000 }, command: null };
        const killed = replica({
            phase: "BACKOFF",
            ready: false,
            restarts: 1,
            lastExitCode: 143,
            lastExitAt: ago(1_000),
            message:
                "The container was stopped because the startup check failed 30 times in a row: nothing answers on port 3000 (dial tcp 127.0.0.1:3000: connect: connection refused); the container listens on no TCP port; it starts again in 10s.",
        });
        expect(decide(facts([killed], { startup }))).toEqual({
            failed: true,
            detail: "A Replica did not pass its Health Check (TCP port 3000) in time while starting, so it was restarted. Check the Health Check, and how long the App takes to start.\nNothing accepted the connection on port 3000.",
            image: false,
            stopped: true,
        });
    });

    it("fails a Replica that listens only on other ports after a minute on a fresh report, not at the deadline", () => {
        const tcp = { http: null, tcp: { port: 3000 }, command: null };
        const listening = (ports: string, startedAt: Date) =>
            replica({
                phase: "RUNNING",
                ready: false,
                readySince: null,
                startedAt,
                message: `The readiness check fails: nothing answers on port 3000 (dial tcp 127.0.0.1:3000: connect: connection refused); the container listens on ${ports}`,
            });
        expect(decide(facts([listening("80", ago(59_000))], { readiness: tcp }))).toBeUndefined();
        expect(decide(facts([listening("80", ago(61_000))], { readiness: tcp }))).toEqual({
            failed: true,
            detail: "A Replica listens on port 80, not 3000. Change the App's port to 80, or make the App listen on 0.0.0.0:3000.",
            image: false,
            stopped: false,
        });
        // The App's own port is likelier one above the system ports, as beside sshd.
        expect(decide(facts([listening("22, 8080", ago(61_000))], { readiness: tcp }))).toMatchObject({
            detail: "A Replica listens on ports 22, 8080, not 3000. Change the App's port to 8080, or make the App listen on 0.0.0.0:3000.",
        });
        // Listening on the checked port, as on ::1 alone, is no other port: it waits for the deadline.
        expect(decide(facts([listening("3000", ago(61_000))], { readiness: tcp }))).toBeUndefined();
        // A report from a Server that went quiet may predate the port the App opened since.
        const stale = facts([listening("80", ago(61_000))], { readiness: tcp });
        stale.servers = [{ ...stale.servers[0], heartbeatAt: ago(2 * HEARTBEAT_MS + 1) }] as RolloutFacts["servers"];
        expect(decide(stale)).toBeUndefined();
        // A Health Check that lets the App start for longer gets that whole allowance.
        expect(decide(facts([listening("80", ago(61_000))], { readiness: tcp, startupSeconds: 300 }))).toBeUndefined();
    });

    it("waits for a slow App that opens an auxiliary port first, and counts it ready once its own port answers", () => {
        const tcp = { http: null, tcp: { port: 3000 }, command: null };
        // Node's inspector answers at once; the App itself still runs its migrations.
        const inspecting = replica({
            phase: "RUNNING",
            ready: false,
            readySince: null,
            startedAt: ago(45_000),
            message:
                "The readiness check fails: nothing answers on port 3000 (dial tcp 127.0.0.1:3000: connect: connection refused); the container listens on 9229",
        });
        expect(decide(facts([inspecting], { readiness: tcp, minReadySeconds: 0 }))).toBeUndefined();
        const serving = { ...inspecting, ready: true, readySince: ago(1_000), message: null };
        expect(decide(facts([serving], { readiness: tcp, minReadySeconds: 0 }))).toEqual({ failed: false });
    });

    it("says what the Replicas wait for at the deadline, and fails at once on a wait that never ends by itself", () => {
        const unplaced = facts([], { progressDeadlineSeconds: 60 });
        const room = "No Server can take a new Replica of this App: Server b lacks free memory.";
        expect(decide({ ...unplaced, waiting: { detail: room, terminal: false } })).toEqual({
            failed: true,
            detail: `${room} The new Replicas did not become ready within 1 minute.`,
            image: false,
            stopped: false,
        });
        const early = facts([replica({ phase: "PENDING", ready: false })]);
        expect(decide({ ...early, waiting: { detail: room, terminal: false } })).toBeUndefined();
        const refused = "Server b has no room for the App's Volume at /data.";
        expect(decide({ ...early, waiting: { detail: refused, terminal: true } })).toEqual({
            failed: true,
            detail: refused,
            image: false,
            stopped: false,
        });
        expect(decide({ ...facts([replica()]), waiting: { detail: refused, terminal: true } })).toEqual({
            failed: false,
        });
    });

    it("fails at the progress deadline with what kept the Replicas, or with no cause", () => {
        const deadline = { progressDeadlineSeconds: 60 };
        expect(decide(facts([replica({ phase: "PULLING", ready: false })], deadline))).toEqual({
            failed: true,
            detail: "The new Replicas did not become ready within 1 minute.",
            image: false,
            stopped: false,
        });
        const crashing = replica({
            phase: "BACKOFF",
            ready: false,
            restarts: 1,
            lastExitCode: 1,
            lastExitAt: ago(1_000),
            lastExitOutput: "boom",
            message: "The container exited with code 1; it starts again in 10s.",
        });
        expect(decide(facts([crashing], deadline))).toEqual({
            failed: true,
            detail: "A Replica stopped with exit code 1 and keeps restarting. The App exited with an error. Check the App's logs. The new Replicas did not become ready within 1 minute.",
            output: "boom",
            image: false,
            stopped: false,
        });
    });
});

describe("replicaProblems", () => {
    const tcp = { http: null, tcp: { port: 3000 }, command: null };
    const notAnswering = (listens: string, startedAt: Date) =>
        replica({
            phase: "RUNNING",
            ready: false,
            readySince: null,
            startedAt,
            message: `The readiness check fails: nothing answers on port 3000 (dial tcp 127.0.0.1:3000: connect: connection refused); the container listens on ${listens}`,
        });
    const told = (replicas: RolloutReplica[], rollout: Partial<RolloutFacts["rollout"]> = {}) =>
        replicaProblems(facts(replicas, { readiness: tcp, ...rollout })).map(({ detail }) => detail);

    it("tells no port problem while the App starts, as every App answers nowhere for a moment", () => {
        expect(told([notAnswering("no TCP port", ago(5_000))])).toEqual([]);
        expect(told([notAnswering("9229", ago(29_000))])).toEqual([]);
    });

    it("tells a port problem that outlasted the start grace", () => {
        expect(told([notAnswering("no TCP port", ago(31_000))])).toEqual([
            "No Replica accepts connections on port 3000. Check that the App listens on 0.0.0.0:3000, or change its port.",
        ]);
        expect(told([notAnswering("9229", ago(31_000))])).toEqual([
            "A Replica listens on port 9229, not 3000. Change the App's port to 9229, or make the App listen on 0.0.0.0:3000.",
        ]);
    });

    it("waits out the Health Check's Start period too", () => {
        expect(told([notAnswering("no TCP port", ago(60_000))], { startPeriodSeconds: 60 })).toEqual([]);
        expect(told([notAnswering("no TCP port", ago(91_000))], { startPeriodSeconds: 60 })).toHaveLength(1);
    });

    it("tells nothing once the Replica is ready, whatever its last failure said", () => {
        const failed = notAnswering("9229", ago(120_000));
        expect(told([{ ...failed, ready: true, readySince: ago(1_000) }])).toEqual([]);
    });

    it("tells a problem that is not about ports at once", () => {
        const http = { http: { path: "/health", port: 3000 }, tcp: null, command: null };
        const missing = replica({
            phase: "RUNNING",
            ready: false,
            readySince: null,
            startedAt: ago(5_000),
            message: "The readiness check fails: GET /health on port 3000 answered 404: Not Found",
        });
        expect(replicaProblems(facts([missing], { readiness: http })).map(({ detail }) => detail)).toHaveLength(1);
    });
});

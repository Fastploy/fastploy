import type { AgentContainerStatus } from "@/shared/agent-protocol/v1/runtime";
import { lostColumns, type ObservedReplica, observedColumns, replicaEvents } from "./runtime-report.utils";

const SUBNET = "10.42.4.0/23";

const pending: ObservedReplica = {
    phase: "PENDING",
    ready: false,
    restarts: 0,
    crashes: 0,
    startedAt: null,
    readySince: null,
    servedSince: null,
    lastExitCode: null,
    lastExitSignal: null,
    lastExitOomKilled: null,
    lastExitAt: null,
    lastExitOutput: null,
    message: null,
    ports: [],
    address: null,
};

const container = (changes: Partial<AgentContainerStatus> = {}): AgentContainerStatus => ({
    id: "r-a",
    app: "app",
    environment: "env",
    phase: "RUNNING",
    ready: false,
    restarts: 0,
    crashes: 0,
    startedAt: "2026-12-04T10:00:00Z",
    readySince: null,
    lastExit: null,
    message: null,
    ports: [80],
    address: "10.42.4.7",
    ...changes,
});

const reasons = (previous: ObservedReplica, next: ObservedReplica) =>
    replicaEvents(previous, next).map(({ reason }) => reason);

describe("observedColumns", () => {
    it("maps a container's state and its last exit onto the Replica's columns", () => {
        const exit = { code: 137, signal: "SIGKILL", oomKilled: true, finishedAt: "2026-12-04T09:59:50Z", output: "x" };
        expect(observedColumns(container({ lastExit: exit, restarts: 1, crashes: 1 }), pending, SUBNET)).toEqual({
            ...pending,
            phase: "RUNNING",
            restarts: 1,
            crashes: 1,
            startedAt: new Date("2026-12-04T10:00:00Z"),
            lastExitCode: 137,
            lastExitSignal: "SIGKILL",
            lastExitOomKilled: true,
            lastExitAt: new Date("2026-12-04T09:59:50Z"),
            lastExitOutput: "x",
            ports: [80],
            address: "10.42.4.7",
        });
    });

    it("remembers that a container served while its check fails, until it starts again", () => {
        const at = "2026-12-04T10:00:09Z";
        const served = observedColumns(container({ ready: true, readySince: at }), pending, SUBNET);
        const late = observedColumns(container(), served, SUBNET);
        expect(late).toMatchObject({ ready: false, readySince: null, servedSince: new Date(at) });
        const again = observedColumns(container({ startedAt: "2026-12-04T10:05:00Z" }), late, SUBNET);
        expect(again.servedSince).toBeNull();
        expect(observedColumns(null, late, SUBNET).servedSince).toBeNull();
    });

    it("keeps no address outside the Server's own container subnet", () => {
        expect(observedColumns(container({ address: "10.42.5.200" }), pending, SUBNET).address).toBe("10.42.5.200");
        for (const address of ["10.42.6.2", "10.43.0.1", "192.0.2.7"])
            expect(observedColumns(container({ address }), pending, SUBNET)).toMatchObject({
                phase: "RUNNING",
                address: null,
            });
        expect(observedColumns(container(), pending, null).address).toBeNull();
    });

    it("stops a Replica whose container is gone, keeping its last exit but not its address", () => {
        const running = {
            ...pending,
            phase: "RUNNING",
            ready: true,
            lastExitCode: 1,
            ports: [80],
            address: "10.42.4.7",
        };
        expect(observedColumns(null, running, SUBNET)).toEqual({
            ...running,
            phase: "STOPPED",
            ready: false,
            ports: [],
            address: null,
        });
        expect(lostColumns(running)).toEqual({ ...running, phase: "LOST", ready: false, ports: [], address: null });
    });
});

describe("replicaEvents", () => {
    const running = observedColumns(container(), pending, SUBNET);

    it("names a start, readiness and a failed readiness check", () => {
        expect(reasons(pending, running)).toEqual(["STARTED"]);
        const ready = { ...running, ready: true };
        expect(reasons(running, ready)).toEqual(["READY"]);
        expect(replicaEvents(ready, { ...running, message: "The readiness check fails: 503" })).toEqual([
            { reason: "CHECK_FAILED", message: "The readiness check fails: 503" },
        ]);
        expect(reasons(ready, running)).toEqual([]);
    });

    it("names an exit, an out-of-memory kill and a start that failed", () => {
        const at = new Date("2026-12-04T10:01:00Z");
        const exited = { ...running, phase: "BACKOFF", restarts: 1, lastExitAt: at, lastExitCode: 3 };
        expect(replicaEvents(running, exited)).toEqual([
            { reason: "EXITED", message: "The container exited with code 3." },
        ]);
        expect(reasons(running, { ...exited, lastExitOomKilled: true, message: "memory" })).toEqual(["OOM_KILLED"]);
        expect(replicaEvents(pending, { ...pending, phase: "BACKOFF", message: "pull failed" })).toEqual([
            { reason: "START_FAILED", message: "pull failed" },
        ]);
        expect(reasons(exited, { ...exited, message: "again" })).toEqual([]);
    });

    it("names pulling, a refused spec, a removal and a loss", () => {
        expect(reasons(pending, { ...pending, phase: "PULLING" })).toEqual(["PULLING"]);
        expect(replicaEvents(pending, { ...pending, phase: "FAILED", message: null })).toEqual([
            { reason: "FAILED", message: "The Server cannot run it." },
        ]);
        expect(reasons(running, { ...running, phase: "STOPPED" })).toEqual(["STOPPED"]);
        expect(reasons(running, lostColumns(running))).toEqual(["LOST"]);
        expect(reasons(running, { ...running, phase: "STARTING" })).toEqual([]);
    });
});

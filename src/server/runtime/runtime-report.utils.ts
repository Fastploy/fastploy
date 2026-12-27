import type { AgentContainerStatus } from "@/shared/agent-protocol/v1/runtime";
import { ContainerCidrUtils } from "../compute/container-cidr.utils";

export type ObservedReplica = {
    phase: string;
    ready: boolean;
    restarts: number;
    crashes: number;
    startedAt: Date | null;
    readySince: Date | null;
    /** First ready since the container started; kept while a check fails. */
    servedSince: Date | null;
    lastExitCode: number | null;
    lastExitSignal: string | null;
    lastExitOomKilled: boolean | null;
    lastExitAt: Date | null;
    lastExitOutput: string | null;
    message: string | null;
    ports: number[];
    address: string | null;
};

export type ReplicaEvent = { reason: string; message: string };

const dateOrNull = (value: string | null) => (value === null ? null : new Date(value));

/** `subnet` is the reporting Server's container subnet. */
export function observedColumns(
    container: AgentContainerStatus | null,
    previous: ObservedReplica,
    subnet: string | null,
): ObservedReplica {
    if (!container) {
        return {
            ...previous,
            phase: "STOPPED",
            ready: false,
            startedAt: null,
            readySince: null,
            servedSince: null,
            ports: [],
            address: null,
        };
    }
    const exit = container.lastExit;
    const startedAt = dateOrNull(container.startedAt);
    const readySince = dateOrNull(container.readySince);
    const goesOn = startedAt !== null && previous.startedAt?.getTime() === startedAt.getTime();
    return {
        phase: container.phase,
        ready: container.ready,
        restarts: container.restarts,
        crashes: container.crashes,
        startedAt,
        readySince,
        servedSince: (goesOn ? previous.servedSince : null) ?? readySince,
        lastExitCode: exit?.code ?? null,
        lastExitSignal: exit?.signal ?? null,
        lastExitOomKilled: exit?.oomKilled ?? null,
        lastExitAt: dateOrNull(exit?.finishedAt ?? null),
        lastExitOutput: exit?.output ?? null,
        message: container.message,
        ports: container.ports,
        address: ContainerCidrUtils.ownAddress(subnet, container.address),
    };
}

export function lostColumns(previous: ObservedReplica): ObservedReplica {
    return { ...previous, phase: "LOST", ready: false, readySince: null, servedSince: null, ports: [], address: null };
}

const RUNNING = new Set(["STARTING", "RUNNING"]);

function exitEvent(previous: ObservedReplica, next: ObservedReplica): ReplicaEvent | undefined {
    const exited =
        next.lastExitAt !== null &&
        (previous.lastExitAt?.getTime() !== next.lastExitAt.getTime() || next.restarts > previous.restarts);
    if (!exited) return undefined;
    const why = next.message ?? `The container exited with code ${next.lastExitCode}.`;
    return next.lastExitOomKilled ? { reason: "OOM_KILLED", message: why } : { reason: "EXITED", message: why };
}

function phaseEvent(previous: ObservedReplica, next: ObservedReplica): ReplicaEvent | undefined {
    if (next.phase === previous.phase) return undefined;
    if (RUNNING.has(next.phase) && !RUNNING.has(previous.phase))
        return { reason: "STARTED", message: "The container started." };
    if (next.phase === "PULLING") return { reason: "PULLING", message: "Pulling the image." };
    if (next.phase === "FAILED") return { reason: "FAILED", message: next.message ?? "The Server cannot run it." };
    if (next.phase === "STOPPED") return { reason: "STOPPED", message: "The container was stopped and removed." };
    if (next.phase === "LOST")
        return { reason: "LOST", message: "Its Server no longer reports it: the container is gone." };
    return undefined;
}

function readinessEvent(previous: ObservedReplica, next: ObservedReplica): ReplicaEvent | undefined {
    if (next.ready && !previous.ready) return { reason: "READY", message: "The container is ready." };
    if (!next.ready && previous.ready && RUNNING.has(next.phase) && next.message)
        return { reason: "CHECK_FAILED", message: next.message };
    return undefined;
}

function startFailedEvent(previous: ObservedReplica, next: ObservedReplica, exit: ReplicaEvent | undefined) {
    if (exit || next.phase !== "BACKOFF" || previous.phase === "BACKOFF" || !next.message) return undefined;
    return { reason: "START_FAILED", message: next.message };
}

export function replicaEvents(previous: ObservedReplica, next: ObservedReplica): ReplicaEvent[] {
    const exit = exitEvent(previous, next);
    return [
        exit,
        startFailedEvent(previous, next, exit),
        phaseEvent(previous, next),
        readinessEvent(previous, next),
    ].filter((event): event is ReplicaEvent => event !== undefined);
}

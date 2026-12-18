import { useEffect, useRef, useState } from "react";
import type { ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import { ReplicaLogCursor } from "@/shared/utils/replica-log-cursor";
import { logLineFeed } from "@/web/lib/utils/log-line-feed";
import { readSseData } from "@/web/lib/utils/read-sse-data";
import { TextStream } from "@/web/lib/utils/text-stream";

/** One Replica a console reads; `name` and `detail` mark its lines when the console reads several at once. */
export type LogSource = { replicaId: string; name?: string; detail?: string };

/** A streamed line, with the Replica it came from when several stream together, and the time it sorts by. */
export type StreamedLogLine = ParsedAppLogLine & { source?: { name: string; detail?: string }; at: number };

type LogBuffer =
    | { status: "playing"; displayed: StreamedLogLine[] }
    | { status: "paused"; displayed: StreamedLogLine[]; pending: StreamedLogLine[] };

type Connection = "loading" | "connected" | "reconnecting" | "disconnected";

/** The state of each stream, tied to the list it was opened for so a new list starts out loading. */
type Connections = { replicas: readonly LogSource[]; states: Connection[] };

const EMPTY_BUFFER: LogBuffer = { status: "playing", displayed: [] };
const NO_REPLICAS: readonly LogSource[] = [];

/**
 * The live logs of one Replica, or of several as one log in time order: each Replica has its own stream, which
 * resumes on its own after a drop. `replicas` must keep its identity while the same Replicas are read.
 */
export function useReplicaLogStream({
    replicas,
    lineCount,
    sinceSeconds,
}: {
    replicas: readonly LogSource[];
    lineCount: number;
    sinceSeconds?: number;
}) {
    const [connections, setConnections] = useState<Connections>({ replicas: NO_REPLICAS, states: [] });
    const followedRef = useRef<FollowedReplica[]>([]);
    const [logs, setLogs] = useState<LogBuffer>(EMPTY_BUFFER);

    useEffect(() => {
        if (replicas.length === 0) return;
        setLogs(EMPTY_BUFFER);
        const setConnection = (index: number, connection: Connection) =>
            setConnections((current) => {
                const states = current.replicas === replicas ? current.states : replicas.map(() => "loading" as const);
                return { replicas, states: states.map((value, at) => (at === index ? connection : value)) };
            });
        const deliver = (lines: StreamedLogLine[]) => {
            if (lines.length) setLogs((current) => appendLogBuffer(current, lines, lineCount));
        };
        const marked = replicas.length > 1;
        const followed = replicas.map((replica, index) =>
            followReplica(replica, { lineCount, sinceSeconds, source: marked ? index : undefined }, deliver, (state) =>
                setConnection(index, state),
            ),
        );
        followedRef.current = followed;
        return () => {
            for (const { stop } of followed) stop();
        };
    }, [replicas, lineCount, sinceSeconds]);

    const togglePaused = () =>
        setLogs((current) =>
            current.status === "playing"
                ? { status: "paused", displayed: current.displayed, pending: [] }
                : { status: "playing", displayed: mergeByTime(current.displayed, current.pending, lineCount) },
        );
    const states = connections.replicas === replicas ? connections.states : replicas.map(() => "loading" as const);
    const connection = overallConnection(states);
    return {
        lines: logs.displayed,
        bufferedLineCount: logs.status === "paused" ? logs.pending.length : 0,
        isPaused: logs.status === "paused",
        isConnected: connection === "connected",
        isLoading: connection === "loading",
        isReconnecting: connection === "reconnecting",
        /** The Replicas whose stream ended and does not retry by itself, while others still stream. */
        disconnected:
            connection === "disconnected" ? NO_REPLICAS : replicas.filter((_, at) => states[at] === "disconnected"),
        togglePaused,
        reconnect: () => {
            for (const followed of followedRef.current) followed.reconnect();
        },
    };
}

type FollowedReplica = { stop: () => void; reconnect: () => void };

/**
 * Streams one Replica's log. `source` is its place in the console's list when several stream together: its lines get
 * IDs of their own and are marked with its name.
 */
function followReplica(
    replica: LogSource,
    options: { lineCount: number; sinceSeconds?: number; source?: number },
    deliver: (lines: StreamedLogLine[]) => void,
    onConnection: (connection: Connection) => void,
): FollowedReplica {
    const stream = new TextStream();
    const cursor = new ReplicaLogCursor();
    let connection: Connection = "loading";
    const report = (next: Connection) => {
        connection = next;
        onConnection(next);
    };
    const mark =
        options.source === undefined ? undefined : { name: replica.name ?? replica.replicaId, detail: replica.detail };
    // A line without a time, such as a notice, sorts with the line before it, or as written now when it is the first.
    let lastTime: number | undefined;
    const feed = logLineFeed((lines) =>
        deliver(
            lines.map((line) => {
                lastTime = line.timestamp?.getTime() ?? lastTime ?? Date.now();
                const id = options.source === undefined ? line.id : `${options.source}:${line.id}`;
                return { ...line, id, at: lastTime, ...(mark ? { source: mark } : {}) };
            }),
        ),
    );
    const connect = async () => {
        const sinceTime = cursor.resume();
        const connected = await stream.connect("/api/replica-logs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                replicaId: replica.replicaId,
                linesCount: options.lineCount,
                sinceSeconds: options.sinceSeconds,
                sinceTime,
            }),
        });
        if (!connected) return;
        report("connected");
        for await (const frame of readSseData(stream.chunks())) {
            const text: unknown = JSON.parse(frame);
            if (typeof text !== "string") throw new Error("Invalid log stream response.");
            const fresh = cursor.append(text);
            if (fresh) feed.push(fresh);
        }
    };
    let ended = false;
    const follow = () =>
        void stream.follow(connect, (retrying, error) => {
            ended = !retrying;
            report(retrying ? "reconnecting" : "disconnected");
            if (!retrying && error instanceof Error) feed.push(`[ERROR] ${error.message}\n`);
        });
    follow();
    return {
        stop: () => {
            stream.stop();
            feed.stop();
        },
        // The cursor stays, so a stream started again resumes after the last line it read. A stream that still answers
        // is left alone; one still connecting or waiting to retry tries again now.
        reconnect: () => {
            if (connection === "connected") return;
            if (!ended) {
                stream.restart();
                return;
            }
            ended = false;
            report("loading");
            follow();
        },
    };
}

/**
 * Several streams read as one: connected while any streams, since its lines still arrive; otherwise reconnecting while
 * any is, loading until each has answered, and disconnected once every one ended.
 */
export function overallConnection(connections: readonly Connection[]): Connection {
    if (connections.length === 0) return "loading";
    for (const state of ["connected", "reconnecting", "loading"] as const)
        if (connections.includes(state)) return state;
    return "disconnected";
}

/**
 * Adds lines in time order and keeps only the newest `limit`, so the logs of several Replicas read as one. Lines of one
 * stream arrive in order, so each usually lands at the end; one with an earlier time moves before the later ones.
 */
export function mergeByTime(current: StreamedLogLine[], incoming: StreamedLogLine[], limit: number) {
    if (incoming.length === 0) return current;
    const merged = current.slice();
    for (const line of incoming) {
        let at = merged.length;
        while (at > 0 && (merged[at - 1]?.at ?? Number.NEGATIVE_INFINITY) > line.at) at--;
        merged.splice(at, 0, line);
    }
    return merged.length > limit ? merged.slice(-limit) : merged;
}

function appendLogBuffer(buffer: LogBuffer, incoming: StreamedLogLine[], lineCount: number): LogBuffer {
    return buffer.status === "paused"
        ? { ...buffer, pending: mergeByTime(buffer.pending, incoming, lineCount) }
        : { ...buffer, displayed: mergeByTime(buffer.displayed, incoming, lineCount) };
}

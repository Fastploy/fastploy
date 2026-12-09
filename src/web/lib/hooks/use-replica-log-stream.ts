import { useEffect, useRef, useState } from "react";
import type { ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import { ReplicaLogCursor } from "@/shared/utils/replica-log-cursor";
import { appendBounded, logLineFeed } from "@/web/lib/utils/log-line-feed";
import { readSseData } from "@/web/lib/utils/read-sse-data";
import { TextStream } from "@/web/lib/utils/text-stream";

type LogBuffer =
    | { status: "playing"; displayed: ParsedAppLogLine[] }
    | { status: "paused"; displayed: ParsedAppLogLine[]; pending: ParsedAppLogLine[] };

const EMPTY_BUFFER: LogBuffer = { status: "playing", displayed: [] };

export function useReplicaLogStream({
    replicaId,
    lineCount,
    sinceSeconds,
}: {
    replicaId?: string;
    lineCount: number;
    sinceSeconds?: number;
}) {
    const [connection, setConnection] = useState<"loading" | "connected" | "reconnecting" | "disconnected">("loading");
    const streamRef = useRef<TextStream | undefined>(undefined);
    const [logs, setLogs] = useState<LogBuffer>(EMPTY_BUFFER);

    useEffect(() => {
        if (!replicaId) return;
        const stream = new TextStream();
        streamRef.current = stream;
        const cursor = new ReplicaLogCursor();
        const feed = logLineFeed((lines) => {
            if (lines.length) setLogs((current) => appendLogBuffer(current, lines, lineCount));
        });
        setLogs(EMPTY_BUFFER);
        setConnection("loading");
        const connect = async () => {
            const sinceTime = cursor.resume();
            const connected = await stream.connect("/api/replica-logs", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    replicaId,
                    linesCount: lineCount,
                    sinceSeconds,
                    sinceTime,
                }),
            });
            if (!connected) return;
            setConnection("connected");
            for await (const frame of readSseData(stream.chunks())) {
                const text: unknown = JSON.parse(frame);
                if (typeof text !== "string") throw new Error("Invalid log stream response.");
                const fresh = cursor.append(text);
                if (fresh) feed.push(fresh);
            }
        };
        void stream.follow(connect, (retrying, error) => {
            setConnection(retrying ? "reconnecting" : "disconnected");
            if (!retrying && error instanceof Error) feed.push(`[ERROR] ${error.message}\n`);
        });
        return () => {
            stream.stop();
            feed.stop();
        };
    }, [replicaId, lineCount, sinceSeconds]);

    const togglePaused = () =>
        setLogs((current) =>
            current.status === "playing"
                ? { status: "paused", displayed: current.displayed, pending: [] }
                : { status: "playing", displayed: appendBounded(current.displayed, current.pending, lineCount) },
        );
    return {
        lines: logs.displayed,
        bufferedLineCount: logs.status === "paused" ? logs.pending.length : 0,
        isPaused: logs.status === "paused",
        isConnected: connection === "connected",
        isLoading: connection === "loading",
        isReconnecting: connection === "reconnecting",
        togglePaused,
        reconnect: () => streamRef.current?.retryNow(),
    };
}

function appendLogBuffer(buffer: LogBuffer, incoming: ParsedAppLogLine[], lineCount: number): LogBuffer {
    return buffer.status === "paused"
        ? { ...buffer, pending: appendBounded(buffer.pending, incoming, lineCount) }
        : { ...buffer, displayed: appendBounded(buffer.displayed, incoming, lineCount) };
}

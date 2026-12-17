import { useEffect, useState } from "react";
import { buildLogFrameSchema } from "@/shared/model/build-log-frame.model";
import type { ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import { BUILD_STEP_MARK, friendlyDeploymentLog } from "@/shared/utils/deployment-log.utils";
import { appendBounded, logLineFeed } from "@/web/lib/utils/log-line-feed";
import { readSseData } from "@/web/lib/utils/read-sse-data";
import { TextStream } from "@/web/lib/utils/text-stream";

/** Enough for any real Build; more only costs memory, and a runaway log could crash the tab. */
export const MAX_BUILD_LOG_LINES = 5_000;

/** Each line in plain words, worked out once: the whole log is read again on every frame that streams in. */
const friendlyCache = new WeakMap<ParsedAppLogLine, ParsedAppLogLine | null>();

function friendlyLine(line: ParsedAppLogLine) {
    let friendly = friendlyCache.get(line);
    if (friendly === undefined) {
        const message = friendlyDeploymentLog(line.message);
        friendly = message === undefined ? null : { ...line, message };
        friendlyCache.set(line, friendly);
    }
    return friendly;
}

/** The log in plain words; lines that only help debugging wait behind "Show technical details". */
export function friendlyLines(lines: ParsedAppLogLine[]) {
    // BuildKit repeats a step's name whenever its output resumes after another step's.
    const shownSteps = new Set<string>();
    return lines.flatMap((line) => {
        const friendly = friendlyLine(line);
        if (!friendly) return [];
        if (friendly.message.startsWith(BUILD_STEP_MARK)) {
            if (shownSteps.has(friendly.message)) return [];
            shownSteps.add(friendly.message);
        }
        return [friendly];
    });
}

export type LogConnection = "connecting" | "connected" | "reconnecting" | "disconnected";
/** `trimmed` once the log outgrew `MAX_BUILD_LOG_LINES`: `lines` then holds only its newest. */
type DeploymentLog = { lines: ParsedAppLogLine[]; tail?: ParsedAppLogLine; trimmed: boolean };

const NO_LOG: DeploymentLog = { lines: [], trimmed: false };

/** A Deployment's build and deploy log as it streams in, from where it left off after a reconnect. */
export function useDeploymentLogStream(deploymentId: string | undefined) {
    const [connection, setConnection] = useState<LogConnection>("connecting");
    const [log, setLog] = useState(NO_LOG);

    useEffect(() => {
        if (!deploymentId) return;
        const stream = new TextStream();
        const feed = logLineFeed((lines, tail) =>
            setLog((current) => ({
                lines: appendBounded(current.lines, lines, MAX_BUILD_LOG_LINES),
                tail,
                trimmed: current.trimmed || current.lines.length + lines.length > MAX_BUILD_LOG_LINES,
            })),
        );
        let offset = 0;
        setLog(NO_LOG);
        setConnection("connecting");
        const connect = async () => {
            const connected = await stream.connect("/api/build-logs", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ deploymentId, offset }),
            });
            if (!connected) return;
            setConnection("connected");
            for await (const data of readSseData(stream.chunks())) {
                const frame = buildLogFrameSchema.parse(JSON.parse(data));
                offset = frame.offset;
                feed.push(frame.text);
            }
        };
        void stream.follow(connect, (retrying, error) => {
            setConnection(retrying ? "reconnecting" : "disconnected");
            // Only a log that never arrived is replaced by the reason.
            if (!retrying && error instanceof Error && offset === 0) feed.push(`${error.message}\n`);
        });
        return () => {
            stream.stop();
            feed.stop();
        };
    }, [deploymentId]);

    return { log, connection };
}

export const connectionLabels: Record<LogConnection, string> = {
    connecting: "Connecting…",
    connected: "Streaming live",
    reconnecting: "Reconnecting…",
    disconnected: "Stream disconnected",
};

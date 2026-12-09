import { memo, useEffect, useMemo, useRef, useState } from "react";
import { buildLogFrameSchema } from "@/shared/model/build-log-frame.model";
import type { ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import { BUILD_STEP_MARK, friendlyDeploymentLog } from "@/shared/utils/deployment-log.utils";
import { Label } from "@/web/components/ui/label";
import { Switch } from "@/web/components/ui/switch";
import { appendBounded, logLineFeed } from "@/web/lib/utils/log-line-feed";
import { readSseData } from "@/web/lib/utils/read-sse-data";
import { TextStream } from "@/web/lib/utils/text-stream";
import { cn } from "@/web/lib/utils/utils";
import { CONSOLE_SURFACE_STYLE } from "./console-surface";
import { CopyButton } from "./copy-button";
import { LogLines } from "./log-lines";

/** Enough for any real Build; more only costs memory, and a runaway log could crash the tab. */
const MAX_BUILD_LOG_LINES = 5_000;

/** Its props are all primitives, so a Deployment's ticking clock does not render the whole log again. */
export default memo(function BuildLogsStreamed({
    deploymentId,
    fullHeight = false,
    compact = false,
}: {
    deploymentId?: string;
    fullHeight?: boolean;
    compact?: boolean;
}) {
    const { log, connection } = useDeploymentLogStream(deploymentId);
    const logRef = useRef<HTMLDivElement>(null);
    const [technical, setTechnical] = useState(false);
    const parsed = useMemo(() => (log.tail ? [...log.lines, log.tail] : log.lines), [log]);
    const lines = useMemo(() => (technical ? parsed : friendlyLines(parsed)), [parsed, technical]);

    useEffect(() => {
        if (parsed.length > 0 && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
    }, [parsed]);

    return (
        <div className={cn("flex min-h-0 flex-col gap-2", fullHeight && "h-full flex-1")}>
            <div
                ref={logRef}
                style={CONSOLE_SURFACE_STYLE}
                role="log"
                aria-label="Deployment logs"
                className={cn(
                    "console-surface min-h-0 overflow-auto rounded-lg border border-border p-3 font-mono text-copy-13 leading-relaxed",
                    fullHeight ? "flex-1" : compact ? "h-[280px]" : "h-[400px]",
                )}
            >
                <LogLines lines={lines} placeholder="Waiting for logs…" />
            </div>

            <LogStreamFooter
                connection={connection}
                deploymentId={deploymentId}
                technical={technical}
                onTechnicalChange={setTechnical}
            />
        </div>
    );
});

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
function friendlyLines(lines: ParsedAppLogLine[]) {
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

type LogConnection = "connecting" | "connected" | "reconnecting" | "disconnected";
type DeploymentLog = { lines: ParsedAppLogLine[]; tail?: ParsedAppLogLine };

const NO_LOG: DeploymentLog = { lines: [] };

function useDeploymentLogStream(deploymentId: string | undefined) {
    const [connection, setConnection] = useState<LogConnection>("connecting");
    const [log, setLog] = useState(NO_LOG);

    useEffect(() => {
        if (!deploymentId) return;
        const stream = new TextStream();
        const feed = logLineFeed((lines, tail) =>
            setLog((current) => ({ lines: appendBounded(current.lines, lines, MAX_BUILD_LOG_LINES), tail })),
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

/** Stream state on the left; the switch to the raw stream, and the ID support asks for, on the right. */
function LogStreamFooter({
    connection,
    deploymentId,
    technical,
    onTechnicalChange,
}: {
    connection: LogConnection;
    deploymentId?: string;
    technical: boolean;
    onTechnicalChange: (technical: boolean) => void;
}) {
    return (
        <div className="flex shrink-0 items-center gap-2 text-copy-13 text-muted-foreground">
            <span
                aria-hidden="true"
                className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    connection === "connected" ? "animate-pulse bg-success" : "bg-muted-foreground",
                )}
            />
            {connectionLabels[connection]}
            <div className="ml-auto flex items-center gap-2">
                {technical && deploymentId && <CopyButton value={deploymentId} label="Deployment ID" />}
                <Switch id={`technical-${deploymentId}`} checked={technical} onCheckedChange={onTechnicalChange} />
                <Label htmlFor={`technical-${deploymentId}`} className="text-copy-13 font-normal">
                    Show technical details
                </Label>
            </div>
        </div>
    );
}

const connectionLabels: Record<LogConnection, string> = {
    connecting: "Connecting…",
    connected: "Streaming live",
    reconnecting: "Reconnecting…",
    disconnected: "Stream disconnected",
};

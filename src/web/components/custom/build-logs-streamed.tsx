import { memo, useMemo, useRef, useState } from "react";
import { Label } from "@/web/components/ui/label";
import { Switch } from "@/web/components/ui/switch";
import { useAutoScroll } from "@/web/lib/hooks/use-auto-scroll";
import {
    connectionLabels,
    friendlyLines,
    type LogConnection,
    useDeploymentLogStream,
} from "@/web/lib/hooks/use-deployment-log-stream";
import { cn } from "@/web/lib/utils/utils";
import { CONSOLE_SURFACE_STYLE } from "./console-surface";
import { CopyButton } from "./copy-button";
import { LogLines } from "./log-lines";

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

    const onScroll = useAutoScroll(logRef, parsed.length > 0 ? parsed : undefined);

    return (
        <div className={cn("flex min-h-0 flex-col gap-2", fullHeight && "h-full flex-1")}>
            <div
                ref={logRef}
                onScroll={onScroll}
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

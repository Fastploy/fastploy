import { appContracts } from "@/shared/contracts/app";
import { formatDuration } from "@/shared/format/date";
import type { AppJobRun } from "@/shared/model/app-job.model";
import { AppLogParser } from "@/shared/utils/app-log.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { LogLines } from "@/web/components/custom/log-lines";
import { LogScroller } from "@/web/components/custom/log-scroller";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import CancelRunButton from "./cancel-run-button";
import { type RunStatus, runDuration, runStatus } from "./jobs-view.utils";

const LIVE_OUTPUT_MS = 2_000;

/**
 * One run with its output, live while it runs, and once it ends, how it ended with the end of the output Fastploy
 * kept. `run` is missing until the list holds it.
 */
export default function JobRunDialog({
    appId,
    open,
    title,
    run,
    readonly,
    onClose,
}: {
    appId: string;
    open: boolean;
    title: string;
    run?: AppJobRun;
    readonly: boolean;
    onClose: () => void;
}) {
    const status = run && runStatus(run);
    return (
        <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
            <DialogContent size="full" className="h-[calc(100dvh-4rem)]">
                <DialogHeader
                    actions={
                        run &&
                        status && (
                            <>
                                {!readonly && <CancelRunButton appId={appId} run={run} name={title} />}
                                <RunStatusBadge run={run} status={status} />
                            </>
                        )
                    }
                >
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription className="truncate font-mono">{run?.command ?? "Starting…"}</DialogDescription>
                </DialogHeader>
                <DialogBody className="flex min-h-0 flex-col gap-3">
                    {run?.failure && (
                        <Alert variant={run.status === "SKIPPED" ? "warning" : "destructive"}>
                            <AlertDescription>
                                {run.status === "SKIPPED" ? "Skipped because" : "Failed because"} {run.failure}
                            </AlertDescription>
                        </Alert>
                    )}
                    <RunOutput appId={appId} run={run} />
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}

/** How the run stands and how long it ran, counting each second while it runs. */
function RunStatusBadge({ run, status }: { run: AppJobRun; status: RunStatus }) {
    const elapsed = useElapsedSeconds(run.startedAt, run.status === "RUNNING");
    const duration = run.status === "RUNNING" && elapsed !== undefined ? formatDuration(elapsed) : runDuration(run);
    return (
        <StatusBadge tone={status.tone} busy={status.busy}>
            {run.status === "SKIPPED" ? status.label : `${status.label} · ${duration}`}
        </StatusBadge>
    );
}

function RunOutput({ appId, run }: { appId: string; run?: AppJobRun }) {
    if (run?.status === "SKIPPED")
        return <EmptyState title="Nothing ran" description="Its Server did not start this run." />;
    if (!run) return <EmptyState title="Starting the run" description="Output appears here once it starts." />;
    const running = run.status === "RUNNING";
    // Mounted again when the run ends, so the end Fastploy kept is read once more.
    return <Output key={running ? "live" : "kept"} appId={appId} runId={run.id} running={running} />;
}

/** While the run goes on, read again from its Server every few seconds; once it ended, the end Fastploy kept. */
function Output({ appId, runId, running }: { appId: string; runId: string; running: boolean }) {
    const { data, isPending } = useApiQuery(
        appContracts.getRunOutput,
        { params: { appId, runId } },
        { refetchInterval: running ? LIVE_OUTPUT_MS : false },
    );
    if (isPending) return <EmptyState title={running ? "Starting the run" : "Loading the output"} />;
    const lines = new AppLogParser().push(data ? `${data.output}\n` : "");
    return (
        <LogScroller
            label="Run output"
            newest={data?.output || undefined}
            className="min-h-0 flex-1 overflow-auto rounded-md bg-surface-input p-3"
        >
            <LogLines
                lines={lines}
                placeholder={running ? "Output appears here once it starts." : "This run printed nothing."}
            />
        </LogScroller>
    );
}

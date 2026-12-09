import { appContracts } from "@/shared/contracts/app";
import type { AppJobRun } from "@/shared/model/app-job.model";
import { AppLogParser } from "@/shared/utils/app-log.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { LogLines } from "@/web/components/custom/log-lines";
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
import { RUN_STATUS, runDuration } from "./jobs-view.utils";

/**
 * One run and, once it ends, how it ended with the end of the output Fastploy kept. `run` is missing until the list
 * holds it.
 */
export default function JobRunDialog({
    appId,
    open,
    title,
    run,
    onClose,
}: {
    appId: string;
    open: boolean;
    title: string;
    run?: AppJobRun;
    onClose: () => void;
}) {
    const status = run && RUN_STATUS[run.status];
    return (
        <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
            <DialogContent size="full" className="h-[calc(100dvh-4rem)]">
                <DialogHeader
                    actions={
                        run &&
                        status && (
                            <StatusBadge tone={status.tone} busy={run.status === "RUNNING"}>
                                {run.status === "SKIPPED" ? status.label : `${status.label} · ${runDuration(run)}`}
                            </StatusBadge>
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

function RunOutput({ appId, run }: { appId: string; run?: AppJobRun }) {
    if (run?.status === "SKIPPED")
        return <EmptyState title="Nothing ran" description="Its Server did not start this run." />;
    if (run && run.status !== "RUNNING") return <KeptOutput appId={appId} runId={run.id} />;
    return <EmptyState title="Starting the run" description="Output appears here once it starts." />;
}

/** The output Fastploy kept of a run that ended. */
function KeptOutput({ appId, runId }: { appId: string; runId: string }) {
    const { data, isPending } = useApiQuery(appContracts.getRunOutput, { params: { appId, runId } });
    if (isPending) return <EmptyState title="Loading the output" />;
    const lines = new AppLogParser().push(data ? `${data.output}\n` : "");
    return (
        <div className="min-h-0 flex-1 overflow-auto rounded-md bg-surface-input p-3">
            <LogLines lines={lines} placeholder="This run printed nothing." />
        </div>
    );
}

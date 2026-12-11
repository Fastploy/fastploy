import type { AppJobRun } from "@/shared/model/app-job.model";
import EmptyState from "@/web/components/custom/empty-state";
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
import CancelRunButton from "./cancel-run-button";
import { runDuration, runStatus } from "./jobs-view.utils";
import RunOutput from "./run-output";

/**
 * One run with its output, live while it runs, and, once it ends, how it ended. `run` is missing until the list holds
 * it.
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
                                <StatusBadge tone={status.tone} busy={status.busy}>
                                    {run.status === "SKIPPED" ? status.label : `${status.label} · ${runDuration(run)}`}
                                </StatusBadge>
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
                    {!run && <EmptyState title="Starting the run" description="Output appears here once it starts." />}
                    {run?.status === "SKIPPED" && (
                        <EmptyState title="Nothing ran" description="Its Server did not start this run." />
                    )}
                    {run && run.status !== "SKIPPED" && <RunOutput key={run.id} appId={appId} runId={run.id} />}
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}

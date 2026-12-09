import { formatRelativeTime } from "@/shared/format/date";
import {
    type MaintenanceRunView,
    maintenanceComponentLabels,
    type OperatorMaintenanceView,
} from "@/shared/model/maintenance.model";
import EmptyState from "@/web/components/custom/empty-state";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";

type Tone = "success" | "neutral" | "destructive" | "warning";

const stateBadges: Record<string, { label: string; tone: Tone }> = {
    RUNNING: { label: "Running", tone: "neutral" },
    COMPLETED: { label: "Done", tone: "success" },
    FAILED: { label: "Failed", tone: "destructive" },
    SUPERSEDED: { label: "Replaced by a newer version", tone: "neutral" },
    PENDING: { label: "Waiting", tone: "neutral" },
    DRAINING: { label: "Moving Apps", tone: "neutral" },
    UPDATING: { label: "Updating", tone: "neutral" },
    DONE: { label: "Done", tone: "success" },
    SKIPPED: { label: "Not needed", tone: "neutral" },
};
/** A step still waiting when its run ended never ran: a step before it failed. */
const notRun = { label: "Did not run", tone: "neutral" } as const;
const busyStates = new Set(["DRAINING", "UPDATING"]);

/**
 * Fastploy OS updates across the fleet: the version the control plane runs, why the fleet waits for the
 * canary, and each Compute's run, one Server at a time.
 */
export default function FastployOsUpdates({ view }: { view: OperatorMaintenanceView }) {
    return (
        <Card>
            <CardHeader>
                <CardTitle>Fastploy OS updates</CardTitle>
                <CardDescription>
                    {view.target
                        ? `Every Server moves to Fastploy OS ${view.target.version}, the canary Compute first.`
                        : "This release pins no Fastploy OS, so no Server updates."}
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
                {view.fleetWaitingFor && <p className="text-copy-13 text-muted-foreground">{view.fleetWaitingFor}</p>}
                <UpdateHistory runs={view.runs} />
            </CardContent>
        </Card>
    );
}

function UpdateHistory({ runs }: { runs: MaintenanceRunView[] }) {
    const paged = usePagedItems(runs);
    if (runs.length === 0) {
        return (
            <EmptyState
                size="sm"
                title="No updates yet"
                description="Each Compute's run appears here when a release ships a newer Fastploy OS."
            />
        );
    }
    return (
        <div>
            <ListRowGroup>
                {paged.items.map((run) => (
                    <RunRow key={run.id} run={run} />
                ))}
            </ListRowGroup>
            {paged.pager}
        </div>
    );
}

function RunRow({ run }: { run: MaintenanceRunView }) {
    const { formatDateTime } = useDateFormat();
    const badge = stateBadges[run.state];
    return (
        <ListRow density="comfortable" className="flex-col items-stretch gap-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-label-14 text-foreground">{run.computeName}</span>
                <span className="font-mono text-copy-13 text-muted-foreground">{run.bundleVersion}</span>
                {run.canary && <StatusBadge tone="warning">Canary</StatusBadge>}
                <StatusBadge tone={badge.tone} busy={run.state === "RUNNING"}>
                    {badge.label}
                </StatusBadge>
                <span className="ml-auto text-copy-13 text-muted-foreground" title={formatDateTime(run.createdAt)}>
                    {formatRelativeTime(run.createdAt)}
                </span>
            </div>
            {run.lastError && !run.steps.some((step) => step.error) && (
                <p className="text-copy-13 text-danger">{run.lastError}</p>
            )}
            <ul className="space-y-2">
                {run.steps.map((step) => {
                    const stepBadge =
                        run.state !== "RUNNING" && step.state === "PENDING" ? notRun : stateBadges[step.state];
                    return (
                        <li key={step.id} className="text-copy-13">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="font-mono text-foreground">{step.serverName}</span>
                                {step.component && (
                                    <span className="text-muted-foreground">
                                        {maintenanceComponentLabels[step.component]}
                                    </span>
                                )}
                                <StatusBadge size="sm" tone={stepBadge.tone} busy={busyStates.has(step.state)}>
                                    {stepBadge.label}
                                </StatusBadge>
                            </div>
                            {step.waitingFor && <p className="text-muted-foreground">{step.waitingFor}</p>}
                            {step.error && <p className="text-danger">{step.error}</p>}
                        </li>
                    );
                })}
            </ul>
        </ListRow>
    );
}

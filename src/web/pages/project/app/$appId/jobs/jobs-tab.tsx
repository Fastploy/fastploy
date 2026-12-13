import {
    IconPencil as Edit,
    IconDots as More,
    IconPlayerPlay as Play,
    IconPlus as Plus,
    IconTerminal2 as Terminal,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { formatCron } from "@/shared/format/cron";
import { formatRelativeTime } from "@/shared/format/date";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppJobRun, AppJobsView, CronJobView } from "@/shared/model/app-job.model";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { mutationResult } from "@/web/lib/api/use-api-form";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { useFileGuardedSave } from "../managed-by-file";
import CancelRunButton from "./cancel-run-button";
import CronJobEditDialog from "./cron-job-edit-dialog";
import JobRunDialog from "./job-run-dialog";
import { lastRuns, ofDeletedCronJob, runDuration, runSource, runStatus } from "./jobs-view.utils";
import RunCommandDialog from "./run-command-dialog";

/**
 * Cron jobs and one-off commands of an App, with their runs of the last seven days and their output. Two
 * cards side by side in one settings section: the section title names the first.
 */
export default function JobsTab({
    app,
    readonly,
    everDeployed,
}: {
    app: AppExtendedModel;
    readonly: boolean;
    everDeployed: boolean;
}) {
    const [openRun, setOpenRun] = useState<string>();
    const { view, error } = useAppJobs(app.id);
    const cronJobs = view?.cronJobs ?? [];
    const runs = view?.runs ?? [];
    const shown = runs.find(({ id }) => id === openRun);

    return (
        <>
            <CronJobsCard
                appId={app.id}
                readonly={readonly}
                canRun={!readonly && everDeployed}
                error={error}
                cronJobs={cronJobs}
                runs={runs}
                openRun={setOpenRun}
            />
            <RecentRunsCard
                appId={app.id}
                readonly={readonly}
                canRun={!readonly && everDeployed}
                everDeployed={everDeployed}
                view={view}
                openRun={setOpenRun}
                onStarted={setOpenRun}
            />
            <JobRunDialog
                appId={app.id}
                open={!!openRun}
                title={shown ? runSource(shown, cronJobs) : "Run"}
                run={shown}
                readonly={readonly}
                onClose={() => setOpenRun(undefined)}
            />
        </>
    );
}

/** The App's jobs, read again whenever the App's runs change. */
function useAppJobs(appId: string) {
    const { data, error } = useApiQuery(appContracts.getAppCronJobs, { params: { appId } });
    return { view: data, error: error ? presentFailure(error).summary : undefined };
}

function CronJobsCard({
    appId,
    readonly,
    canRun,
    error,
    cronJobs,
    runs,
    openRun,
}: {
    appId: string;
    readonly: boolean;
    canRun: boolean;
    error?: string;
    cronJobs: CronJobView[];
    runs: AppJobRun[];
    openRun: (runId: string) => void;
}) {
    const { formatDateTime, timeZone } = useDateFormat();
    const last = lastRuns(runs);
    const actions = useCronJobActions(appId, openRun);
    return (
        <CollectionCard
            title="Cron jobs"
            description={null}
            empty="No cron jobs."
            count={cronJobs.length}
            notice={
                error && (
                    <p role="alert" className="text-copy-13 text-danger">
                        {error}
                    </p>
                )
            }
            action={
                !readonly && (
                    <CronJobEditDialog appId={appId}>
                        <Button variant="outline" size="sm">
                            <Plus /> Add cron job
                        </Button>
                    </CronJobEditDialog>
                )
            }
        >
            <ListRowGroup role="list">
                {cronJobs.map((job) => (
                    <ListRow key={job.id} role="listitem" density="comfortable" className="flex-wrap gap-x-4 gap-y-2">
                        <div className="min-w-48 flex-1 space-y-1">
                            <div className="flex min-w-0 items-center gap-2">
                                <span className="truncate text-label-14">{job.name}</span>
                                {!job.nextRunAt && <StatusBadge size="sm">Suspended</StatusBadge>}
                            </div>
                            <p className="flex min-w-0 flex-wrap gap-x-1 text-copy-13 text-muted-foreground">
                                <span title={`${job.schedule} (UTC)`}>{formatCron(job.schedule, timeZone)}</span>
                                {job.nextRunAt && (
                                    <span title={formatDateTime(job.nextRunAt)}>
                                        · next {formatRelativeTime(job.nextRunAt)}
                                    </span>
                                )}
                                <span className="min-w-0 max-w-full truncate font-mono">· {job.command}</span>
                            </p>
                        </div>
                        <LastRun run={last.get(job.id)} openRun={openRun} />
                        {!readonly && <CronJobActions job={job} appId={appId} actions={actions} canRun={canRun} />}
                    </ListRow>
                ))}
            </ListRowGroup>
        </CollectionCard>
    );
}

function LastRun({ run, openRun }: { run?: AppJobRun; openRun: (runId: string) => void }) {
    const { formatDateTime } = useDateFormat();
    if (!run) return <span className="hidden shrink-0 text-copy-13 text-muted-foreground md:inline">Not run yet</span>;
    const status = runStatus(run);
    return (
        <button
            type="button"
            aria-label={`Last run: ${status.label}`}
            className="hidden shrink-0 items-center gap-2 rounded-sm text-copy-13 outline-none focus-visible:focus-ring md:flex"
            onClick={() => openRun(run.id)}
        >
            <StatusBadge tone={status.tone} busy={status.busy}>
                {status.label}
            </StatusBadge>
            <span className="text-muted-foreground" title={formatDateTime(run.startedAt)}>
                {formatRelativeTime(run.startedAt)}
            </span>
        </button>
    );
}

function CronJobActions({
    job,
    appId,
    actions,
    canRun,
}: {
    job: CronJobView;
    appId: string;
    actions: ReturnType<typeof useCronJobActions>;
    /** Runs need a Deployment to run in. */
    canRun: boolean;
}) {
    return (
        <div className="ml-auto flex shrink-0 items-center justify-end gap-1">
            {canRun && (
                <Button variant="ghost" size="sm" onClick={() => void actions.runNow(job)}>
                    <Play /> Run now
                </Button>
            )}
            <CronJobEditDialog appId={appId} cronJob={job}>
                <Button variant="ghost" size="icon" aria-label={`Edit ${job.name}`}>
                    <Edit />
                </Button>
            </CronJobEditDialog>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label={`More actions for ${job.name}`}>
                        <More />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => void actions.setEnabled(job, !job.enabled)}>
                        {job.enabled ? "Suspend schedule" : "Resume schedule"}
                    </DropdownMenuItem>
                    <DropdownMenuItem tone="destructive" onSelect={() => void actions.remove(job)}>
                        Delete
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
}

function useCronJobActions(appId: string, openRun: (runId: string) => void) {
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const guarded = useFileGuardedSave(appId);
    const run = useApiMutation(appContracts.runCronJobNow, { problems: "caller" });
    const enable = useApiMutation(appContracts.setCronJobEnabled, { problems: "caller" });
    const remove = useApiMutation(appContracts.deleteCronJob, { problems: "caller" });
    const params = (job: CronJobView) => ({ appId, name: job.name });
    return {
        runNow: async (job: CronJobView) => {
            const started = await Toast.fromMutation(() => run.mutateAsync({ params: params(job) }), "Run started");
            if (started) openRun(started.runId);
        },
        setEnabled: async (job: CronJobView, enabled: boolean) => {
            await guarded(["cronJobs"], () =>
                Toast.fromAction(() =>
                    mutationResult(
                        () => enable.mutateAsync({ params: params(job), body: { enabled } }),
                        ({ message }) => message,
                    ),
                ),
            );
        },
        remove: async (job: CronJobView) => {
            const confirmed = await openConfirmDialog({
                title: `Delete ${job.name}?`,
                description: "Its schedule and run history are removed, and a run in progress stops.",
                okButton: "Delete cron job",
                destructive: true,
            });
            if (!confirmed) return;
            await guarded(["cronJobs"], () =>
                Toast.fromAction(
                    () => mutationResult(() => remove.mutateAsync({ params: params(job) })),
                    "Cron job deleted",
                ),
            );
        },
    };
}

function RecentRunsCard({
    appId,
    readonly,
    canRun,
    everDeployed,
    view,
    openRun,
    onStarted,
}: {
    appId: string;
    readonly: boolean;
    canRun: boolean;
    everDeployed: boolean;
    view?: AppJobsView;
    openRun: (runId: string) => void;
    onStarted: (name: string) => void;
}) {
    const runs = view?.runs ?? [];
    return (
        <CollectionCard
            title="Recent runs"
            description={everDeployed ? null : "Available after the first deploy."}
            empty={everDeployed ? "No runs yet." : "Available after the first deploy."}
            count={runs.length}
            action={
                canRun && (
                    <RunCommandDialog appId={appId} onStarted={onStarted}>
                        <Button variant="outline" size="sm">
                            <Terminal /> Run command
                        </Button>
                    </RunCommandDialog>
                )
            }
        >
            <ListRowGroup role="list">
                {runs.map((run) => (
                    <RunRow
                        key={run.id}
                        appId={appId}
                        run={run}
                        name={runSource(run, view?.cronJobs ?? [])}
                        deleted={ofDeletedCronJob(run, view?.cronJobs ?? [])}
                        readonly={readonly}
                        openRun={openRun}
                    />
                ))}
            </ListRowGroup>
        </CollectionCard>
    );
}

function RunRow({
    appId,
    run,
    name,
    deleted,
    readonly,
    openRun,
}: {
    appId: string;
    run: AppJobRun;
    name: string;
    deleted: boolean;
    readonly: boolean;
    openRun: (runId: string) => void;
}) {
    const { formatDateTime } = useDateFormat();
    const status = runStatus(run);
    return (
        <ListRow role="listitem" className="gap-4">
            <StatusBadge tone={status.tone} busy={status.busy}>
                {status.label}
            </StatusBadge>
            <div className="min-w-0 flex-1">
                <p className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-label-14">{name}</span>
                    {deleted && (
                        <StatusBadge tone="neutral" size="sm">
                            Deleted
                        </StatusBadge>
                    )}
                </p>
                <p className="truncate font-mono text-copy-13 text-muted-foreground">{run.command}</p>
            </div>
            <p className="hidden shrink-0 text-copy-13 text-muted-foreground tabular-nums md:block">
                <span title={formatDateTime(run.startedAt)}>{formatRelativeTime(run.startedAt)}</span>
                {run.status !== "SKIPPED" && (
                    <>
                        {" · "}
                        <span>{runDuration(run)}</span>
                    </>
                )}
            </p>
            <div className="flex shrink-0 items-center gap-1">
                {!readonly && <CancelRunButton appId={appId} run={run} name={name} />}
                <Button variant="ghost" size="sm" onClick={() => openRun(run.id)}>
                    Logs
                </Button>
            </div>
        </ListRow>
    );
}

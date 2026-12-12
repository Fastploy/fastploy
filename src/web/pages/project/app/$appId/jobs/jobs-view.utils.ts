import { formatDuration } from "@/shared/format/date";
import type { AppJobRun, AppJobRunStatus, CronJobView } from "@/shared/model/app-job.model";

export type RunStatus = {
    label: string;
    tone: "info" | "success" | "destructive" | "warning" | "neutral";
    busy?: boolean;
};

const RUN_STATUS: Record<AppJobRunStatus, RunStatus> = {
    RUNNING: { label: "Running", tone: "info", busy: true },
    SUCCEEDED: { label: "Done", tone: "success" },
    FAILED: { label: "Failed", tone: "destructive" },
    CANCELLED: { label: "Cancelled", tone: "neutral" },
    SKIPPED: { label: "Skipped", tone: "warning" },
};

type RunState = Pick<AppJobRun, "status" | "cancelRequestedAt">;

/** Cancelling until its Server says how the run ended. */
export function runStatus({ status, cancelRequestedAt }: RunState): RunStatus {
    if (status === "RUNNING" && cancelRequestedAt) return { label: "Cancelling", tone: "info", busy: true };
    return RUN_STATUS[status];
}

export const canCancel = ({ status, cancelRequestedAt }: RunState) => status === "RUNNING" && !cancelRequestedAt;

/** What started a run: a Cron job on its schedule, someone's Run now, or a command. */
export function runSource(run: AppJobRun, cronJobs: Pick<CronJobView, "id" | "name">[]) {
    if (!run.cronJobId) return "Command";
    const name = cronJobs.find(({ id }) => id === run.cronJobId)?.name ?? "Deleted cron job";
    return run.trigger === "SCHEDULE" ? name : `${name} · Run now`;
}

/** The newest run of each Cron job, from runs listed newest first. */
export function lastRuns(runs: AppJobRun[]) {
    const last = new Map<string, AppJobRun>();
    for (const run of runs) if (run.cronJobId && !last.has(run.cronJobId)) last.set(run.cronJobId, run);
    return last;
}

export function runDuration(run: Pick<AppJobRun, "startedAt" | "finishedAt">, now = Date.now()) {
    const end = run.finishedAt ? new Date(run.finishedAt).getTime() : now;
    return formatDuration((end - new Date(run.startedAt).getTime()) / 1000);
}

/** Keep asking while a run goes on, or until a run someone just started shows up. */
export function needsRefresh(runs: AppJobRun[], watching?: string) {
    return runs.some(({ status }) => status === "RUNNING") || (!!watching && !runs.some(({ id }) => id === watching));
}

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

type CronJobNames = Pick<CronJobView, "id" | "name">[];

/**
 * A deleted Cron job's runs keep its name but lose its ID, and a scheduled run whose job was deleted before the run
 * was recorded has neither.
 */
const ofCronJob = (run: AppJobRun) => Boolean(run.cronJobId || run.job || run.trigger === "SCHEDULE");

/**
 * What started a run: a Cron job on its schedule, someone's Run now, or a command. A run keeps the name its job had
 * when it ran, so renaming or deleting a job, or giving another job its name, never changes its past runs.
 */
export function runSource(run: AppJobRun, cronJobs: CronJobNames) {
    if (!ofCronJob(run)) return "Command";
    const name = run.job ?? cronJobs.find(({ id }) => id === run.cronJobId)?.name ?? "Deleted cron job";
    return run.trigger === "SCHEDULE" ? name : `${name} · Run now`;
}

/** A run of a Cron job the App no longer has, which its name alone does not say. */
export const ofDeletedCronJob = (run: AppJobRun, cronJobs: CronJobNames) =>
    Boolean(run.job) && !cronJobs.some(({ id }) => id === run.cronJobId);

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

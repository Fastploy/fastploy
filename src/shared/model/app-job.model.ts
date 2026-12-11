import type { AppCronJob } from "@prisma/client";
import * as z from "zod";
import { cronScheduleError } from "../utils/cron-schedule.utils";

const command = z
    .string()
    .trim()
    .min(1, "Enter a command.")
    .max(4_000, "Keep the command under 4,000 characters; put longer scripts in the image.");
const timeoutMinutes = z
    .number()
    .int()
    .min(1)
    .max(24 * 60);

export const cronJobEditZodModel = z.object({
    name: z.string().trim().min(1, "Enter a name.").max(80),
    schedule: z
        .string()
        .trim()
        .superRefine((value, context) => {
            const error = cronScheduleError(value);
            if (error) context.addIssue({ code: "custom", message: error });
        }),
    command,
    enabled: z.boolean(),
    timeoutMinutes,
});
export type CronJobEditModel = z.infer<typeof cronJobEditZodModel>;

export const runCommandZodModel = z.object({ command, timeoutMinutes: timeoutMinutes.optional() });
export type RunCommandModel = z.infer<typeof runCommandZodModel>;

/** A one-off command gets the same limit a new Cron job starts with. */
export const DEFAULT_JOB_TIMEOUT_MINUTES = 60;

/**
 * A followed run is cancelled once its client was silent this long. Longer than an update of the control plane takes,
 * which must not stop the runs people follow meanwhile.
 */
export const FOLLOWED_RUN_SILENCE_MS = 5 * 60_000;

/**
 * CANCELLED: someone stopped it, which is no failure. SKIPPED: a due time its Server did not fire, as when the run before
 * it was still running.
 */
export const APP_JOB_RUN_STATUSES = ["RUNNING", "SUCCEEDED", "FAILED", "CANCELLED", "SKIPPED"] as const;
export type AppJobRunStatus = (typeof APP_JOB_RUN_STATUSES)[number];

/** Whether a run's schedule started it, or a person: Run now, `fastploy cron run`, or a one-off command. */
export const APP_JOB_RUN_TRIGGERS = ["SCHEDULE", "PERSON"] as const;
export type AppJobRunTrigger = (typeof APP_JOB_RUN_TRIGGERS)[number];

/** The most runs one listing returns. */
export const MAX_RUNS_LISTED = 500;

/**
 * Why a run failed, for scripts and agents: the command exited non-zero (EXIT_CODE), ran out of memory, ran past its
 * time limit, could not start (no Server could run it, or its container could not be made), could not download its
 * image, or something else ended it, such as its Server losing it (UNKNOWN).
 */
export const APP_JOB_RUN_FAILURE_REASONS = [
    "EXIT_CODE",
    "OUT_OF_MEMORY",
    "TIMED_OUT",
    "COULD_NOT_START",
    "IMAGE_PULL",
    "UNKNOWN",
] as const;
export type AppJobRunFailureReason = (typeof APP_JOB_RUN_FAILURE_REASONS)[number];

/** Runs and their output stay this long. */
export const JOB_RUN_RETENTION_DAYS = 7;

export type AppJobRun = {
    id: string;
    /** Set for runs of a Cron job, whether its schedule or a person started them. */
    cronJobId?: string;
    /** The Cron job's name; none for a one-off command. */
    job?: string;
    trigger: AppJobRunTrigger;
    command: string;
    status: AppJobRunStatus;
    /** The schedule's time for a run its schedule started. */
    dueAt?: Date;
    startedAt: Date;
    finishedAt?: Date;
    /** When someone asked to cancel it. It stays RUNNING until its Server says how it ended. */
    cancelRequestedAt?: Date;
    /** The command's exit code once it ended; none while it runs, or when its time limit stopped it. */
    exitCode?: number;
    failureReason?: AppJobRunFailureReason;
    /** Why it failed or was skipped, as the end of "Failed because …" or "Skipped because …". */
    failure?: string;
};

export type CronJobView = AppCronJob & { nextRunAt?: Date };

export type AppJobsView = {
    cronJobs: CronJobView[];
    /** Newest first. */
    runs: AppJobRun[];
};

/**
 * Where a run's output comes from: nowhere yet while it waits to start (WAITING), its Server while it runs (LIVE), its
 * Server once more after it ended, until Fastploy kept the end of it (READING), or what Fastploy kept (ENDED).
 */
export const RUN_OUTPUT_STATES = ["WAITING", "LIVE", "READING", "ENDED"] as const;
export type RunOutputState = (typeof RUN_OUTPUT_STATES)[number];
/** As many lines as Fastploy keeps of a run, so a run read live shows no fewer than it does once it ended. */
export const RUN_OUTPUT_LINES = 20_000;

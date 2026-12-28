import { setTimeout as delay } from "node:timers/promises";
import { nextCronRun } from "@/server/utils/cron.utils";
import { withLogContext } from "@/server/utils/log-context.utils";

type JobCallback = (slot: Date) => unknown;

type ScheduledJob = { run: (slot: Date) => Promise<void>; timer?: NodeJS.Timeout };

/** The longest wait one timer takes; a slot further off takes several. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Less than the half minute at which some jobs with seconds have their turn. */
const SPREAD_SECONDS = 25;

/**
 * How long after its slot a job starts. Those scheduled to the minute would otherwise all start in its first second,
 * and the others wait for them; one job's delay is always the same.
 */
function delayOf(jobName: string, cronExpression: string): number {
    if (cronExpression.trim().split(/\s+/).length !== 5) return 0;
    const sum = [...jobName].reduce((hash, letter) => (hash * 31 + letter.charCodeAt(0)) >>> 0, 0);
    return (sum % SPREAD_SECONDS) * 1000;
}

type JobRun = { startedAt: number; maxRunMs?: number };

/** The worker's heartbeat reports those past their limit. */
const jobRuns = new Map<string, JobRun>();

class ScheduleService {
    /** By job name. */
    readonly jobs = new Map<string, ScheduledJob>();

    /**
     * The schedule is UTC and may start with seconds; one without them starts within its minute's first half (delayOf),
     * still given the slot itself. One run at a time: a turn that comes while the last run is still
     * going is skipped. A job with `maxRunMs` logs every skipped turn past that and counts as overdue for health. A
     * failed run is logged; the job keeps its schedule. A schedule without a next turn is logged and its job dropped,
     * so one bad schedule never stops the others.
     */
    scheduleJob(jobName: string, cronExpression: string, callback: JobCallback, maxRunMs?: number) {
        // Each run logs with the job's name, and with the Compute it worked on when it worked on one.
        const job: ScheduledJob = {
            run: (slot) => withLogContext({ job: jobName }, () => this.runGuarded(jobName, maxRunMs, slot, callback)),
        };
        this.cancelJob(jobName);
        this.jobs.set(jobName, job);
        // Scheduled again between its slot and its start, as a changed Backup schedule is, it keeps that turn.
        this.waitForNext(jobName, job, cronExpression, new Date(Date.now() - delayOf(jobName, cronExpression)));
        if (this.jobs.has(jobName)) console.log(`[${ScheduleService.name}] Job scheduled with cron ${cronExpression}`);
    }

    /** A timer can fire a moment early, so the next slot counts from the last one, never the same slot again. */
    private waitForNext(jobName: string, job: ScheduledJob, cronExpression: string, after: Date) {
        let slot: Date;
        try {
            slot = nextCronRun(cronExpression, after);
        } catch (error) {
            console.error(`[${ScheduleService.name}] Job ${jobName} has no next turn on ${cronExpression}.`, error);
            this.jobs.delete(jobName);
            return;
        }
        const startsAt = slot.getTime() + delayOf(jobName, cronExpression);
        const wait = () => {
            const left = startsAt - Date.now();
            job.timer = setTimeout(left > MAX_TIMER_MS ? wait : fire, Math.min(left, MAX_TIMER_MS));
        };
        const fire = () => {
            this.waitForNext(jobName, job, cronExpression, new Date(Math.max(slot.getTime(), Date.now())));
            void job.run(slot);
        };
        wait();
    }

    private async runGuarded(jobName: string, maxRunMs: number | undefined, slot: Date, callback: JobCallback) {
        const current = jobRuns.get(jobName);
        if (current) {
            const runningMs = Date.now() - current.startedAt;
            if (current.maxRunMs !== undefined && runningMs > current.maxRunMs)
                console.error(
                    `[${ScheduleService.name}] Job ${jobName} has run for ${Math.round(runningMs / 1000)} s, past its ${current.maxRunMs / 1000} s limit; skipping this turn.`,
                );
            return;
        }
        const run = { startedAt: Date.now(), maxRunMs };
        jobRuns.set(jobName, run);
        try {
            await callback(slot);
        } catch (error) {
            console.error(`[${ScheduleService.name}] Job ${jobName} failed.`, error);
        } finally {
            if (jobRuns.get(jobName) === run) jobRuns.delete(jobName);
        }
    }

    async whenIdle(timeoutMs: number): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (jobRuns.size > 0 && Date.now() < deadline) await delay(100);
    }

    /** For health. */
    overdueJobs(now = Date.now()): string[] {
        return [...jobRuns]
            .filter(([, run]) => run.maxRunMs !== undefined && now - run.startedAt > run.maxRunMs)
            .map(([jobName]) => jobName);
    }

    cancelJob(jobName: string) {
        const job = this.jobs.get(jobName);
        if (job) {
            clearTimeout(job.timer);
            this.jobs.delete(jobName);
            console.log(`[${ScheduleService.name}] Job ${jobName} cancelled`);
        }
    }

    cancelAllJobs() {
        for (const jobName of this.getAllJobs()) this.cancelJob(jobName);
    }

    getAllJobs() {
        return [...this.jobs.keys()];
    }
}

const scheduleService = new ScheduleService();
export default scheduleService;

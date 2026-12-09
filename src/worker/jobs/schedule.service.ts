import { setTimeout as delay } from "node:timers/promises";
import * as schedule from "node-schedule";
import { withLogContext } from "@/server/utils/log-context.utils";

type JobRun = { startedAt: number; maxRunMs?: number };

/** The worker's heartbeat reports those past their limit. */
const jobRuns = new Map<string, JobRun>();

class ScheduleService {
    schedule = schedule;

    /**
     * One run at a time: a turn that comes while the last run is still going is skipped. A job with `maxRunMs` logs
     * every skipped turn past that and counts as overdue for health. A failed run is logged; the job keeps its
     * schedule.
     */
    scheduleJob(jobName: string, cronExpression: string, callback: schedule.JobCallback, maxRunMs?: number) {
        // Each run logs with the job's name, and with the Compute it worked on when it worked on one.
        const job = new this.schedule.Job(jobName, (fireDate: Date) =>
            withLogContext({ job: jobName }, () => this.runGuarded(jobName, maxRunMs, fireDate, callback)),
        );
        job.schedule({ rule: cronExpression, tz: "Etc/UTC" });
        console.log(`[${ScheduleService.name}] Job scheduled with cron ${cronExpression}`);
    }

    private async runGuarded(
        jobName: string,
        maxRunMs: number | undefined,
        fireDate: Date,
        callback: schedule.JobCallback,
    ) {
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
            await callback(fireDate);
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
        const job = this.schedule.scheduledJobs[jobName];
        if (job) {
            job.cancel();
            console.log(`[${ScheduleService.name}] Job ${jobName} cancelled`);
        }
    }

    cancelAllJobs() {
        for (const jobName of this.getAllJobs()) this.cancelJob(jobName);
    }

    getAllJobs() {
        return Object.keys(this.schedule.scheduledJobs ?? {});
    }
}

const scheduleService = new ScheduleService();
export default scheduleService;

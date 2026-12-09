import { bind } from "@/api/bind";
import appJobService from "@/server/jobs/app-job.service";
import { jobContracts } from "@/shared/contracts/v1/app-jobs";

export const jobRoutes = [
    bind(jobContracts.listCronJobs, async ({ resolved }) => {
        const { app } = resolved;
        const jobs = await appJobService.listCronJobs(app.id);
        return jobs.map(({ name, schedule, command, enabled, timeoutMinutes, nextRunAt, lastRun }) => ({
            name,
            schedule,
            command,
            enabled,
            timeoutMinutes,
            nextRunAt: nextRunAt ?? null,
            lastRun: lastRun
                ? {
                      id: lastRun.id,
                      status: lastRun.status,
                      exitCode: lastRun.exitCode ?? null,
                      startedAt: lastRun.startedAt,
                      finishedAt: lastRun.finishedAt ?? null,
                      failureReason: lastRun.failureReason ?? null,
                      failure: lastRun.failure ?? null,
                  }
                : null,
        }));
    }),
    bind(jobContracts.runCronJob, async ({ params, resolved }) => {
        // A deploy key may: it can already ship code that reads the App's secrets.
        const { app } = resolved;
        return { id: await appJobService.runNowByName(app.id, params.name) };
    }),
];

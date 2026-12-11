import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import appJobService from "@/server/jobs/app-job.service";
import appJobRunService from "@/server/jobs/app-job-run.service";
import runOutputService from "@/server/jobs/run-output.service";
import { appJobsContracts } from "@/shared/contracts/app/app-jobs";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";

async function jobIdOf(appId: string, name: string) {
    const job = await dataAccess.client.appCronJob.findFirst({ where: { appId, name }, select: { id: true } });
    if (!job) throw new ApiNotFoundException();
    return job.id;
}

export const appJobsRoutes = [
    bind(appJobsContracts.getAppCronJobs, ({ params }) => appJobService.getView(params.appId)),
    bind(appJobsContracts.saveCronJob, async ({ params, body }) => {
        await appJobService.save(params.appId, body);
        return { message: "Cron job saved" };
    }),
    bind(appJobsContracts.setCronJobEnabled, async ({ params, body }) => {
        await appJobService.setEnabled(params.appId, await jobIdOf(params.appId, params.name), body.enabled);
        return { message: body.enabled ? "Cron job resumed" : "Cron job suspended" };
    }),
    bind(appJobsContracts.deleteCronJob, async ({ params }) => {
        await appJobService.delete(params.appId, await jobIdOf(params.appId, params.name));
        return undefined;
    }),
    bind(appJobsContracts.runCronJobNow, async ({ params }) => ({
        runId: await appJobService.runNowByName(params.appId, params.name),
    })),
    bind(appJobsContracts.runCommand, async ({ params, body }) => ({
        runId: await appJobService.runCommand(params.appId, body.command, body.timeoutMinutes),
    })),
    bind(appJobsContracts.cancelRun, async ({ params }) => {
        await appJobRunService.cancel(params.runId);
        return undefined;
    }),
    bind(appJobsContracts.getRunOutput, async ({ params, query }) => {
        const output = await runOutputService.read(params.appId, params.runId, query.since);
        if (!output) throw new ApiNotFoundException();
        return output;
    }),
];

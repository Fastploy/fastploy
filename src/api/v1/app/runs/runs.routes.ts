import { bind } from "@/api/bind";
import appJobService from "@/server/jobs/app-job.service";
import appJobRunService from "@/server/jobs/app-job-run.service";
import runOutputService from "@/server/jobs/run-output.service";
import { runContracts } from "@/shared/contracts/v1/app-runs";
import type { AppJobRun } from "@/shared/model/app-job.model";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";

const toApiRun = ({ cronJobId: _, job, exitCode, ...run }: AppJobRun) => ({
    ...run,
    job: job ?? null,
    exitCode: exitCode ?? null,
});

export const runRoutes = [
    bind(runContracts.listRuns, async ({ query, resolved }) => {
        const { app } = resolved;
        const since = query.since ? new Date(query.since) : undefined;
        const runs = await appJobService.listRunsOf(app.id, { job: query.job, since, limit: query.limit });
        return runs.map(toApiRun);
    }),
    bind(runContracts.runCommand, async ({ body, resolved }) => {
        // A deploy key may run commands: it can already ship code that reads the App's secrets.
        const { app } = resolved;
        return { id: await appJobService.runCommand(app.id, body.command, body.timeoutMinutes, body.followed) };
    }),
    bind(runContracts.followRun, async ({ params, resolved: { app } }) => {
        await appJobRunService.follow(app.id, params.runId);
        return undefined;
    }),
    bind(runContracts.cancelRun, async ({ params }) => {
        await appJobRunService.cancel(params.runId);
        return undefined;
    }),
    bind(runContracts.getRun, async ({ params, resolved }) => {
        const { app } = resolved;
        const run = await appJobService.getRun(app.id, params.runId);
        if (!run) throw new ApiNotFoundException();
        return toApiRun(run);
    }),
    bind(runContracts.getRunLogs, async ({ params, query, resolved }) => {
        const { app } = resolved;
        const logs = await runOutputService.logs(app.id, params.runId, query.since);
        if (logs === undefined) throw new ApiNotFoundException();
        return { logs };
    }),
];

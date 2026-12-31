import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import { dateFormat } from "@/shared/format/date";
import { type Command, type Input, text } from "../command";
import { CliError } from "../errors";
import { orNoRun, type Run } from "../runs";
import { ENVIRONMENT_OPTION, linkedService } from "../workspace";
import { sinceOf } from "./logs";
import { follow, runResult } from "./run";

type CronJob = OutputOf<typeof v1Contracts.listCronJobs>[number];

/** "28 Oct 2026, 03:00 UTC". */
const time = (value?: Date | null) => (value ? dateFormat("UTC").formatDateTime(value) : "-");

const OUTCOME = { SUCCEEDED: "Succeeded", CANCELLED: "Cancelled", SKIPPED: "Skipped" };

/** "Succeeded", "Running", "Cancelling", or "Failed (exit 3)" and the like. */
function outcome({
    status,
    exitCode,
    failureReason,
    cancelRequestedAt,
}: Pick<Run, "status" | "exitCode" | "cancelRequestedAt"> & { failureReason?: string | null }) {
    if (status === "RUNNING") return cancelRequestedAt ? "Cancelling" : "Running";
    if (status !== "FAILED") return OUTCOME[status];
    if (failureReason && failureReason !== "EXIT_CODE")
        return `Failed (${failureReason.toLowerCase().replaceAll("_", " ")})`;
    return exitCode === null ? "Failed" : `Failed (exit ${exitCode})`;
}

function cronJobLine(job: CronJob) {
    const last = job.lastRun
        ? `last ${outcome(job.lastRun)} ${time(job.lastRun.finishedAt ?? job.lastRun.startedAt)}`
        : "no runs in the last 7 days";
    const next = !job.enabled ? "suspended" : job.nextRunAt ? `next ${time(job.nextRunAt)}` : "check schedule";
    return `${job.name}  ${job.schedule}  ${next}  ${last}`;
}

export const cron: Command = {
    name: "cron",
    changes: false,
    summary:
        "List a service's cron jobs: each schedule (UTC), whether it is on, its next run, and how its latest run went",
    usage: "[service]",
    ...ENVIRONMENT_OPTION,
    async run(context, input) {
        const { client, service } = await linkedService(context, input);
        const list = await client.call(v1Contracts.listCronJobs, { params: { appId: service.appId } });
        return {
            data: { service: service.name, cronJobs: list },
            text: list.length ? list.map(cronJobLine).join("\n") : `${service.name} has no cron jobs.`,
        };
    },
};

function runLine(run: Run) {
    const who = run.trigger === "SCHEDULE" ? "schedule" : "person";
    const due = run.dueAt ? `due ${time(run.dueAt)}, ` : "";
    const ended = run.finishedAt ? `, ended ${time(run.finishedAt)}` : "";
    const why = run.failure ? ` because ${run.failure}` : "";
    return `${run.id}  ${run.job ?? "command"}  ${who}  ${outcome(run)}  ${due}started ${time(run.startedAt)}${ended}${why}`;
}

export const cronRuns: Command = {
    name: "cron runs",
    changes: false,
    summary:
        "List a service's recent runs of cron jobs and commands, newest first, scheduled and started by a person alike, with when each was due, started and ended, its exit code and why it failed. Fastploy keeps runs 7 days",
    usage: "[service] [job]",
    options: { ...ENVIRONMENT_OPTION.options, since: { type: "string" }, limit: { type: "string" } },
    help: {
        ...ENVIRONMENT_OPTION.help,
        since: "Only runs that started since then: 10m, 2h, 1d, or a date and time (7d)",
        limit: "At most this many runs, up to 500 (50)",
    },
    async run(context, input) {
        const query = runsQuery(input, context.now());
        const { client, service } = await linkedService(context, input);
        const job = input.positionals[1];
        const runs = await client.call(v1Contracts.listRuns, { params: { appId: service.appId }, query });
        const none = job
            ? `${job} of ${service.name} has not run in that time.`
            : `${service.name} has no runs in that time.`;
        return {
            data: { service: service.name, job: job ?? null, runs },
            text: runs.length ? runs.map(runLine).join("\n") : none,
        };
    },
};

function runsQuery(input: Input, now: number) {
    const limit = Number(text(input, "limit") ?? 50);
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= 500))
        throw new CliError("--limit takes a whole number from 1 to 500.");
    const job = input.positionals[1];
    return { limit, since: sinceOf(text(input, "since") ?? "7d", now) ?? "", ...(job ? { job } : {}) };
}

export const cronCancel: Command = {
    name: "cron cancel",
    changes: true,
    summary:
        "Cancel a run of a cron job or command in progress, however it started, by the ID fastploy cron runs lists: its Server sends the stop signal, then kills what is left after the service's grace period. The schedule goes on",
    usage: "<service> <run>",
    ...ENVIRONMENT_OPTION,
    async run(context, input) {
        const runId = input.positionals[1];
        if (!runId || input.positionals.length > 2)
            throw new CliError("Name the service and the run, by the ID fastploy cron runs lists.", "usage");
        const { client, service, environment } = await linkedService(context, input);
        const params = { appId: service.appId, runId };
        await client.call(v1Contracts.cancelRun, { params }).catch(orNoRun(service.name, runId, environment));
        const run = await client.call(v1Contracts.getRun, { params });
        const data = { service: service.name, run: runId, job: run.job, status: run.status };
        if (run.status !== "RUNNING" && run.status !== "CANCELLED")
            throw new CliError(`Run ${runId} already ended: ${outcome(run)}.`, "already_ended", 1, data);
        const text =
            run.status === "CANCELLED"
                ? `Run ${runId} is cancelled.`
                : `Cancelling run ${runId}. fastploy cron runs ${service.name}${environment} shows it as Cancelled once its Server stopped it.`;
        return { data: { ...data, cancelRequestedAt: run.cancelRequestedAt }, text };
    },
};

export const cronRun: Command = {
    name: "cron run",
    changes: true,
    summary:
        "Run a cron job now, exactly as its schedule runs it (the same image, variables, files, time limit and working directory), print its output as it comes and exit with its exit code",
    usage: "<service> <job>",
    ...ENVIRONMENT_OPTION,
    async run(context, input) {
        const name = input.positionals[1];
        if (!input.positionals[0] || !name || input.positionals.length > 2)
            throw new CliError("Name the service and the job, as in fastploy cron run web nightly-report.", "usage");
        const { client, service, environment } = await linkedService(context, input);
        const list = await client.call(v1Contracts.listCronJobs, { params: { appId: service.appId } });
        const job = list.find((item) => item.name === name);
        if (!job)
            throw new CliError(
                `${service.name} has no cron job ${name}. It has: ${list.map((item) => item.name).join(", ") || "none"}.`,
                "not_found",
            );
        const { id: run } = await client.call(v1Contracts.runCronJob, {
            params: { appId: service.appId, name },
        });
        context.log(`Running ${name} of ${service.name} as run ${run}.`);
        const ended = await follow(context, client, { appId: service.appId, runId: run }, job.timeoutMinutes);
        return runResult(context, { name: service.name, environment }, ended, job.timeoutMinutes);
    },
};

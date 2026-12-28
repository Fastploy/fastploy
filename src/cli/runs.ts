import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import type { Api } from "./api";
import { CliError } from "./errors";

export type Run = OutputOf<typeof v1Contracts.getRun>;

export const LINE_TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /;

/** Says where runs are listed when the service has no run with this ID. */
export function orNoRun(service: string, runId: string, environment: string) {
    return (error: unknown): never => {
        if (error instanceof CliError && error.code === "not_found")
            throw new CliError(
                `${service} has no run ${runId}. fastploy cron runs ${service}${environment} lists the runs of the last 7 days.`,
                "not_found",
            );
        throw error;
    };
}

export async function runLog(
    client: Api,
    { name: service, appId }: { name: string; appId: string },
    runId: string,
    environment: string,
) {
    const params = { appId, runId };
    const [run, { logs: output }] = await Promise.all([
        client.call(v1Contracts.getRun, { params }),
        client.call(v1Contracts.getRunLogs, { params }),
    ]).catch(orNoRun(service, runId, environment));
    const printed = output
        .split("\n")
        .filter(Boolean)
        .map((line) => line.replace(LINE_TIME, ""));
    const { job, status, exitCode, failureReason, failure } = run;
    return {
        data: { service, run: runId, job, status, exitCode, failureReason, failure, lines: printed },
        text: printed.length ? printed.join("\n") : `${runId} printed nothing.`,
    };
}

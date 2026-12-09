import { v1Contracts } from "@/shared/contracts/v1";
import { DEFAULT_JOB_TIMEOUT_MINUTES } from "@/shared/model/app-job.model";
import { ReplicaLogCursor } from "@/shared/utils/replica-log-cursor";
import type { Api } from "../api";
import { type Command, type Input, text } from "../command";
import type { CliContext } from "../context";
import { CliError, ExitCode } from "../errors";
import { LINE_TIME } from "../runs";
import { ENVIRONMENT_OPTION, linkedService } from "./logs";

const POLL_MS = 2_000;
/** How long past a run's time limit the CLI waits to hear that its Compute stopped it. */
const GRACE_MS = 60_000;
/** Words a shell reads as they are, the ones Python's shlex.quote leaves alone. */
const PLAIN_WORD = /^[\w@%+=:,./-]+$/;

/** Nothing in them expands. */
function shellLine(words: string[]) {
    return words.map((word) => (PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");
}

function timeoutMinutes(input: Input) {
    const minutes = Number(text(input, "timeout") ?? DEFAULT_JOB_TIMEOUT_MINUTES);
    if (!(Number.isInteger(minutes) && minutes >= 1 && minutes <= 24 * 60))
        throw new CliError("--timeout takes a whole number of minutes from 1 to 1440.");
    return minutes;
}

type RunParams = { appId: string; runId: string };

/** The cursor skips lines it already returned. */
async function readOutput(client: Api, params: RunParams, cursor: ReplicaLogCursor, ended: boolean) {
    const since = cursor.resume();
    const { logs } = await client.call(v1Contracts.getRunLogs, { params, query: since ? { since } : {} });
    // Once the run ended, nothing completes a last line that has no newline.
    const complete = ended && logs && !logs.endsWith("\n") ? `${logs}\n` : logs;
    return cursor
        .append(complete)
        .split("\n")
        .slice(0, -1)
        .map((line) => line.replace(LINE_TIME, ""));
}

export async function follow(context: CliContext, client: Api, params: RunParams, minutes: number) {
    const cursor = new ReplicaLogCursor();
    const output: string[] = [];
    const deadline = context.now() + minutes * 60_000 + GRACE_MS;
    for (;;) {
        const run = await client.call(v1Contracts.getRun, { params });
        const ended = run.status !== "RUNNING";
        const lines = await readOutput(client, params, cursor, ended);
        if (!context.json) for (const line of lines) context.print(line);
        output.push(...lines);
        if (ended || context.now() > deadline) return { run, output };
        await context.sleep(POLL_MS);
    }
}

export const runOnce: Command = {
    name: "run",
    changes: true,
    summary:
        "Run a command once in a new container of a service's current Deployment, with its variables, secrets and files, print its output as it comes and exit with its exit code. Options go before --; the words after it run as given, without a shell: use sh -c '…' for pipes, && or $VARIABLES",
    usage: "[service] -- <command...>",
    options: { ...ENVIRONMENT_OPTION.options, timeout: { type: "string" } },
    help: {
        ...ENVIRONMENT_OPTION.help,
        timeout: `Minutes the command may run before Fastploy stops it, up to 1440 (${DEFAULT_JOB_TIMEOUT_MINUTES})`,
    },
    async run(context, input) {
        if (!input.passthrough.length || input.positionals.length > 1)
            throw new CliError("Give the command after --, as in fastploy run web -- yarn db:migrate.", "usage");
        const minutes = timeoutMinutes(input);
        const { client, service } = await linkedService(context, input);
        const command = shellLine(input.passthrough);
        const { id } = await client.call(v1Contracts.runCommand, {
            params: { appId: service.appId },
            body: { command, timeoutMinutes: minutes },
        });
        context.log(`Running ${command} in ${service.name} as run ${id}.`);
        const ended = await follow(context, client, { appId: service.appId, runId: id }, minutes);
        return runResult(context, service.name, ended, minutes);
    },
};

export function runResult(
    context: CliContext,
    service: string,
    { run, output }: Awaited<ReturnType<typeof follow>>,
    minutes: number,
) {
    const { id, job, exitCode, status, startedAt, finishedAt, failureReason, failure } = run;
    const name = `Run ${id}`;
    const data = { service, run: id, job, status, exitCode, output, startedAt, finishedAt, failureReason, failure };
    if (status === "RUNNING")
        throw new CliError(
            `${name} did not end within ${minutes} minutes. Its Compute stops it at that limit; fastploy cron runs ${service} shows how it ends.`,
            "timeout",
            ExitCode.timeout,
            data,
        );
    // A failed run without an exit code, or with 0, has no code of the command's to pass on.
    if (status === "FAILED" && !exitCode)
        throw new CliError(`${name} failed because ${failure}`, "run_failed", 1, data);
    if (failure) context.log(`${name} failed because ${failure}`);
    return { data, text: "", exitCode: exitCode ?? 0 };
}

import { v1Contracts } from "@/shared/contracts/v1";
import { DEFAULT_JOB_TIMEOUT_MINUTES, FOLLOWED_RUN_SILENCE_MS } from "@/shared/model/app-job.model";
import { ReplicaLogCursor } from "@/shared/utils/replica-log-cursor";
import type { Api } from "../api";
import { type Command, type Input, shellWord, text } from "../command";
import type { CliContext } from "../context";
import { CliError, ExitCode } from "../errors";
import { LINE_TIME } from "../runs";
import { ENVIRONMENT_OPTION, linkedService } from "../workspace";

const POLL_MS = 2_000;
/** How long past a run's time limit the CLI waits to hear that its Compute stopped it. */
const GRACE_MS = 60_000;
function timeoutMinutes(input: Input) {
    const minutes = Number(text(input, "timeout") ?? DEFAULT_JOB_TIMEOUT_MINUTES);
    if (!(Number.isInteger(minutes) && minutes >= 1 && minutes <= 24 * 60))
        throw new CliError("--timeout takes a whole number of minutes from 1 to 1440.");
    return minutes;
}

type RunParams = { appId: string; runId: string };

const RENEW_MS = 30_000;
/** How long the CLI waits to hear that a run it cancelled ended. */
const CANCEL_WAIT_MS = 60_000;
/** The silence, and the minute between two looks for silent runs. */
const STOPS_ITSELF = `Fastploy stops it within ${FOLLOWED_RUN_SILENCE_MS / 60_000 + 1} minutes`;
/** As a shell reports a program that the signal ended. */
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
type StopSignal = keyof typeof SIGNAL_EXIT;
const SIGNALS = Object.keys(SIGNAL_EXIT) as StopSignal[];
const UNREACHABLE = new Set(["network", "server_error"]);

/** The first one is heard; the next ends the CLI at once, as without this. */
function listenForStop(context: CliContext) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const heard: { signal?: StopSignal } = {};
    const close = () => {
        for (const signal of SIGNALS) process.off(signal, listen);
    };
    const listen = (signal: StopSignal) => {
        close();
        heard.signal = signal;
        // Its terminal closed: a write there fails, which would end the CLI before it cancelled the run.
        if (signal === "SIGHUP")
            for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
        context.log(`Cancelling the run. Press Ctrl+C again to leave at once; then ${STOPS_ITSELF}.`);
        resolve();
    };
    for (const signal of SIGNALS) process.on(signal, listen);
    return { heard, stopped: promise, close };
}

/**
 * Keeps a run going while this process follows it, and cancels it on Ctrl+C. An update of Fastploy or a short loss of
 * the connection is waited out, as the run goes on meanwhile.
 */
class FollowedRun {
    private heardAt: number;
    private renewedAt: number;
    private cancelledAt?: number;

    constructor(
        private readonly context: CliContext,
        private readonly client: Api,
        private readonly params: RunParams,
        private readonly stop: ReturnType<typeof listenForStop>,
    ) {
        this.heardAt = context.now();
        this.renewedAt = this.heardAt;
    }

    async keep() {
        const now = this.context.now();
        const { params } = this;
        if (this.stop.heard.signal) {
            if (this.cancelledAt !== undefined) return;
            await this.client.call(v1Contracts.cancelRun, { params }, { retry: true });
            this.cancelledAt = now;
        } else if (now - this.renewedAt >= RENEW_MS) {
            await this.client.call(v1Contracts.followRun, { params }, { retry: true });
            this.renewedAt = now;
        }
    }

    async reach<T>(read: () => Promise<T>): Promise<T> {
        for (;;) {
            try {
                const answer = await read();
                this.heardAt = this.context.now();
                return answer;
            } catch (error) {
                if (!(error instanceof CliError && UNREACHABLE.has(error.code))) throw error;
                const silent = this.context.now() - this.heardAt;
                if (this.stop.heard.signal || silent >= FOLLOWED_RUN_SILENCE_MS)
                    throw new CliError(
                        `${error.message} Run ${this.params.runId} may still run: ${STOPS_ITSELF}.`,
                        error.code,
                    );
                await this.pause();
            }
        }
    }

    async pause() {
        const { signal } = this.stop.heard;
        const sleep = this.context.sleep(POLL_MS);
        await (signal ? sleep : Promise.race([sleep, this.stop.stopped]));
    }

    waitedOut() {
        return this.cancelledAt !== undefined && this.context.now() - this.cancelledAt > CANCEL_WAIT_MS;
    }
}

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

export async function follow(
    context: CliContext,
    client: Api,
    params: RunParams,
    minutes: number,
    followed?: FollowedRun,
) {
    const cursor = new ReplicaLogCursor();
    const output: string[] = [];
    const deadline = context.now() + minutes * 60_000 + GRACE_MS;
    const read = async () => {
        await followed?.keep();
        const run = await client.call(v1Contracts.getRun, { params });
        const lines = await readOutput(client, params, cursor, run.status !== "RUNNING");
        if (!context.json) for (const line of lines) context.print(line);
        output.push(...lines);
        return run;
    };
    for (;;) {
        const run = await (followed ? followed.reach(read) : read());
        if (run.status !== "RUNNING" || context.now() > deadline || followed?.waitedOut()) return { run, output };
        await (followed ? followed.pause() : context.sleep(POLL_MS));
    }
}

export const runOnce: Command = {
    name: "run",
    changes: true,
    summary:
        "Run a command once in a new container of a service's current Deployment, with its variables, secrets and files, print its output as it comes and exit with its exit code. Ctrl+C cancels it, and so do 5 minutes without a connection. Options go before --; the words after it run as given: use sh -c '…' for pipes, && or $VARIABLES. The image needs a shell (sh)",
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
        const { client, service, environment } = await linkedService(context, input);
        const command = input.passthrough.map(shellWord).join(" ");
        // Before the run exists, so Ctrl+C never leaves one behind.
        const stop = listenForStop(context);
        try {
            const { id } = await client.call(v1Contracts.runCommand, {
                params: { appId: service.appId },
                body: { command, timeoutMinutes: minutes, followed: true },
            });
            context.log(`Running ${command} in ${service.name} as run ${id}.`);
            const params = { appId: service.appId, runId: id };
            const followed = new FollowedRun(context, client, params, stop);
            const ended = await follow(context, client, params, minutes, followed);
            return runResult(context, { name: service.name, environment }, ended, minutes, stop.heard.signal);
        } finally {
            stop.close();
        }
    },
};

type Followed = Awaited<ReturnType<typeof follow>>;

function resultData(service: string, { run, output }: Followed) {
    const { id, job, exitCode, status, startedAt, finishedAt, failureReason, failure } = run;
    return { service, run: id, job, status, exitCode, output, startedAt, finishedAt, failureReason, failure };
}

/** Cancelled by the signal, or by someone else meanwhile. A run that ended on its own before that keeps its result. */
function assertNotCancelled(service: string, ended: Followed, signal?: StopSignal) {
    const { id, status } = ended.run;
    if (status !== "CANCELLED" && !(signal && status === "RUNNING")) return;
    const message =
        status === "RUNNING"
            ? `Run ${id} is cancelled but has not ended yet. Its Server kills it once the service's grace period is over.`
            : `Run ${id} was cancelled.`;
    const exitCode = signal ? SIGNAL_EXIT[signal] : ExitCode.failure;
    throw new CliError(message, "cancelled", exitCode, resultData(service, ended));
}

export function runResult(
    context: CliContext,
    { name: service, environment }: { name: string; environment: string },
    ended: Followed,
    minutes: number,
    signal?: StopSignal,
) {
    assertNotCancelled(service, ended, signal);
    const { id, exitCode, status, failure } = ended.run;
    const name = `Run ${id}`;
    const data = resultData(service, ended);
    if (status === "RUNNING")
        throw new CliError(
            `${name} did not end within ${minutes} minutes. Its Compute stops it at that limit; fastploy cron runs ${service}${environment} shows how it ends.`,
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

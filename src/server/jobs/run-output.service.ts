import { RUN_OUTPUT_LINES, type RunOutputState } from "@/shared/model/app-job.model";
import { ServerOfflineException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { SERVER_REACH, serverReach } from "../compute/server-connection.utils";
import runtimeClient from "../runtime/runtime-client";
import { keepOutputEnd, OUTPUT_READ_MS } from "../runtime/task.service";
import appJobRunService from "./app-job-run.service";

/** A read since a time returns all of them. */
const RUN_LOG_LINES = 5_000;

type StoredRun = NonNullable<Awaited<ReturnType<typeof appJobRunService.find>>>;
type RunTask = NonNullable<StoredRun["container"]>;

/** `since` is RFC 3339; each line starts with its time. */
function linesSince(output: string, since?: string) {
    if (!since) return output;
    const from = Date.parse(since);
    return output
        .split("\n")
        .filter((line) => {
            const at = Date.parse(line.slice(0, line.indexOf(" ")));
            return Number.isNaN(at) || at >= from;
        })
        .join("\n");
}

/** The task that writes the run's log on its Server; none before it started and once it ended. */
function runningTask({ task, container }: StoredRun): RunTask | undefined {
    if (!task?.startedAt || task.finishedAt) return container;
    return { taskId: task.id, environmentId: task.environmentId, serverId: task.serverId };
}

function stateWithoutTask({ run, task, outputMissed }: StoredRun): Exclude<RunOutputState, "LIVE"> {
    if (run.status !== "RUNNING") return outputMissed ? "READING" : "ENDED";
    // Once its task ended, the run ends when the task's output was read.
    return task?.finishedAt ? "READING" : "WAITING";
}

async function isOffline(serverId: string | null) {
    if (!serverId) return false;
    const server = await dataAccess.client.computeNode.findUnique({ where: { id: serverId }, select: SERVER_REACH });
    return !!server && serverReach(server, new Date()) !== "CONNECTED";
}

/** What a run printed. `since` is RFC 3339 and each line follows its time, so a client can follow by polling. */
class RunOutputService {
    /** From its Server while it runs, then the end Fastploy kept. Empty until its container starts. */
    async logs(appId: string, runId: string, since?: string) {
        const stored = await appJobRunService.find(appId, runId);
        if (!stored) return undefined;
        const target = runningTask(stored);
        if (!target) return linesSince(stored.output, since);
        return runtimeClient.logText(target, since ? { since } : { tail: RUN_LOG_LINES });
    }

    /**
     * As `logs`, with what the output waits for. A first read of a run in progress returns as much as Fastploy keeps
     * of one that ended, so reading on from it past the run's end misses no line.
     */
    async read(appId: string, runId: string, since?: string) {
        const stored = await appJobRunService.find(appId, runId);
        if (!stored) return undefined;
        const target = runningTask(stored);
        if (target) return this.readLive(target, since);
        const state = stateWithoutTask(stored);
        const serverOffline = state !== "ENDED" && (await isOffline(stored.serverId));
        return { state, serverOffline, output: linesSince(stored.output, since) };
    }

    private async readLive(target: RunTask, since?: string) {
        const state = "LIVE" as const;
        const signal = AbortSignal.timeout(OUTPUT_READ_MS);
        try {
            const text = await runtimeClient.logText(target, {
                ...(since ? { since } : { tail: RUN_OUTPUT_LINES }),
                signal,
            });
            return { state, serverOffline: false, output: since ? text : keepOutputEnd(text).output };
        } catch (error) {
            // A Server that went away a moment ago still looks connected, and answers nothing.
            if (error instanceof ServerOfflineException || signal.aborted)
                return { state, serverOffline: true, output: "" };
            throw error;
        }
    }
}

const runOutputService = new RunOutputService();
export default runOutputService;

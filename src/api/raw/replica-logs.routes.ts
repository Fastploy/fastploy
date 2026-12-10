import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import runtimeClient, { formatLogEntry, type ReplicaTarget } from "@/server/runtime/runtime-client";
import { ensureReadApp } from "@/server/utils/shared-authorization.utils";
import { recheckStreamAccess } from "@/server/utils/stream-access.utils";
import { streamContracts } from "@/shared/contracts/raw/streams";
import { LOGS_STOPPED } from "@/shared/utils/app-log.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import { SSE_HEADERS } from "./sse";

/** A Replica in a crash loop first shows why its last run ended and that run's output. */
export const replicaLogsRoute = bind(streamContracts.streamReplicaLogs, async ({ identity, body, request }) => {
    const session = identity.session;
    const { replicaId, linesCount, sinceSeconds, sinceTime } = body;
    if (!replicaId) return new Response("Choose a Replica to show its logs.", { status: 400 });
    const target = await runtimeClient.target(replicaId);
    await ensureReadApp(identity, target.appId);

    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let stopRecheck: (() => void) | undefined;
    let resume: (() => void) | undefined;
    const lifecycle = new AbortController();
    const encoder = new TextEncoder();
    const stop = () => {
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        stopRecheck?.();
        lifecycle.abort();
        resume?.();
    };
    const readable = new ReadableStream<Uint8Array>({
        start(controller) {
            const send = (text: string) => {
                if (!closed && text) controller.enqueue(encoder.encode(`data: ${JSON.stringify(text)}\n\n`));
            };
            /** Waits while the browser reads slower than the Replica prints. */
            const room = () =>
                (controller.desiredSize ?? 1) > 0 || closed
                    ? Promise.resolve()
                    : new Promise<void>((resolve) => {
                          resume = resolve;
                      });
            const finish = (error?: unknown) => {
                if (closed) return;
                if (error && !lifecycle.signal.aborted) {
                    console.error(`Unable to stream the logs of Replica ${replicaId}:`, error);
                    send(`${LOGS_STOPPED}${error instanceof Error ? error.message : "the Server went away"}\n`);
                }
                controller.close();
                stop();
            };
            heartbeat = setInterval(() => {
                if (!closed && (controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(": heartbeat\n\n"));
            }, 15_000);
            stopRecheck = recheckStreamAccess(
                request.headers,
                session,
                (current) => UserGroupUtils.sessionHasReadAccessForApp(current, target.appId),
                finish,
            );
            const follow = async () => {
                if (!sinceTime) await sendCrash(target, linesCount, send);
                const since =
                    sinceTime ?? (sinceSeconds ? new Date(Date.now() - sinceSeconds * 1000).toISOString() : undefined);
                for await (const entry of runtimeClient.logs(target, {
                    tail: sinceTime ? undefined : linesCount,
                    since,
                    follow: true,
                    signal: lifecycle.signal,
                })) {
                    if (closed) return;
                    send(formatLogEntry(entry));
                    await room();
                }
                finish();
            };
            void follow().catch(finish);
        },
        pull() {
            resume?.();
            resume = undefined;
        },
        cancel: stop,
    });
    return new Response(readable, { headers: SSE_HEADERS });
});

async function sendCrash(target: ReplicaTarget, linesCount: number, send: (text: string) => void) {
    const replica = await dataAccess.client.replica.findUnique({
        where: { id: target.replicaId },
        select: {
            phase: true,
            restarts: true,
            lastExitCode: true,
            lastExitSignal: true,
            lastExitOomKilled: true,
            lastExitOutput: true,
        },
    });
    if (replica?.phase !== "BACKOFF" || replica.lastExitCode === null) return;
    send(crashNotice(target.replicaId, replica));
    const previous = await runtimeClient.logText(target, { previous: true, tail: linesCount }).catch(() => "");
    send(
        previous ||
            (replica.lastExitOutput
                ? `${replica.lastExitOutput}\n`
                : "[Fastploy] The Server no longer keeps the output of that run.\n"),
    );
}

function crashNotice(
    replicaId: string,
    exit: {
        restarts: number;
        lastExitCode: number | null;
        lastExitSignal: string | null;
        lastExitOomKilled: boolean | null;
    },
) {
    const why = exit.lastExitOomKilled
        ? " (killed for using more memory than its limit)"
        : exit.lastExitSignal
          ? ` (${exit.lastExitSignal})`
          : "";
    const restarts = exit.restarts === 1 ? "1 restart" : `${exit.restarts} restarts`;
    return `[Fastploy] Replica ${replicaId} exited with code ${exit.lastExitCode}${why} after ${restarts} and keeps restarting. Output of its last run:\n`;
}

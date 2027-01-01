import { StringDecoder } from "node:string_decoder";
import type { DefaultEventsMap, Socket } from "socket.io";
import * as z from "zod";
import type { AgentExecExit } from "@/shared/agent-protocol/v1/runtime";
import { ApiNotFoundException, ServerOfflineException, ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "../../shared/model/sim-session.model";
import {
    type TerminalSetupInfoModel,
    terminalInputZodModel,
    terminalSetupInfoZodModel,
} from "../../shared/model/terminal-setup-info.model";
import { StreamUtils } from "../../shared/utils/stream.utils";
import dataAccess from "../adapters/db.client";
import userSessionService from "../auth/user-session.service";
import runtimeClient, { type RuntimeExec } from "../runtime/runtime-client";
import { pauseWhileUnread } from "../utils/flow-control.utils";
import { toWebHeaders } from "../utils/http-headers.utils";
import { ensureWriteApp } from "../utils/shared-authorization.utils";
import { recheckTerminalAccess } from "../utils/stream-access.utils";

interface TerminalStrean {
    terminalSessionKey: string;
    exec?: RuntimeExec;
    inputEvent?: string;
    inputListener?: (data: unknown) => void;
    resizeEvent?: string;
    resizeListener?: (size: unknown) => void;
    socket?: Socket;
    closed?: boolean;
    flow?: ReturnType<typeof pauseWhileUnread>;
    appId?: string;
}

type OpenedApp = { id: string; projectId: string; environmentId: string };

type TerminalOpenResult = { status: "success" } | { status: "error"; message: string };

/** What a shell may leave unread before its client, which floods it, loses the socket. */
const MAX_UNREAD_INPUT_BYTES = 1024 * 1024;
/** Open at once on one connection: the dashboard opens one at a time. */
const MAX_TERMINALS = 16;
const terminalSizeZodModel = z.object({
    columns: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
});

/** The image's bash when it has one, else its sh: a shell opens in one click, with nothing to pick. */
const SHELL = ["/bin/sh", "-c", "if command -v bash >/dev/null 2>&1; then exec bash; fi; exec sh"];

const dim = (text: string) => `\r\n\x1b[2m${text}\x1b[0m\r\n`;
const red = (text: string) => `\r\n\x1b[31m${text}\x1b[0m\r\n`;

/** What the browser shows when the shell ends; nothing for `exit`, which the person typed. */
function exitMessage(exit: AgentExecExit) {
    if (exit.error && /no such file or directory|executable file not found/.test(exit.error))
        return red("This App's image has no shell: a shell needs /bin/sh in the image.");
    if (exit.error) return red(exit.error);
    if (exit.oomKilled) return red("The shell was killed: the container ran out of memory.");
    if (exit.code === 0) return "";
    const signal = exit.signal ? ` (${exit.signal})` : "";
    return dim(`The shell exited with code ${exit.code}${signal}.`);
}

/** Why a shell didn't open, in words for the person: what Fastploy says about it, else that it didn't. */
function openFailure(error: unknown) {
    if (error instanceof ApiNotFoundException) return "This Replica is no longer running. Open the shell again.";
    if (error instanceof ServerOfflineException) return "The Replica's Server isn't answering. Try again in a moment.";
    if (error instanceof ServiceException) return error.message;
    return "The shell couldn't start. Try again.";
}

export class TerminalService {
    streamTerminal(
        socket: Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, { userSession?: UserSession }>,
    ) {
        const original = socket.data.userSession;
        if (!original) {
            socket.disconnect(true);
            return;
        }
        const streamsOfSocket = new Set<TerminalStrean>();
        const drained = () => {
            for (const stream of streamsOfSocket) if (!stream.closed) stream.flow?.drained();
        };
        socket.conn.on("drain", drained);
        let disconnected = false;
        const headers = toWebHeaders(socket.request.headers);
        const currentSession = async () => {
            const session = await userSessionService.getFromHeaders(headers, { recheck: true });
            if (session?.userId !== original.userId || session.organizationId !== original.organizationId)
                throw new Error("Unauthorized");
            return session;
        };
        const end = () => {
            disconnected = true;
            socket.conn.off("drain", drained);
            stopRecheck();
            for (const stream of streamsOfSocket) this.cleanupLogStream(stream);
        };
        const revoke = () => {
            end();
            socket.disconnect(true);
        };
        const stopRecheck = recheckTerminalAccess(
            headers,
            original,
            async (session) => {
                for (const { closed, appId } of streamsOfSocket)
                    if (!closed && appId) await ensureWriteApp({ type: "session", session }, appId);
                return true;
            },
            revoke,
        );

        // Socket.IO does not wait for a listener, so this one may not reject: that would end the process.
        socket.on("openTerminal", async (podInfo: unknown, acknowledge?: unknown) => {
            const answer = (result: TerminalOpenResult) => {
                if (typeof acknowledge === "function") acknowledge(result);
            };
            try {
                const terminalInfo = terminalSetupInfoZodModel.parse(podInfo);
                const streamInputKey = StreamUtils.getInputStreamName(terminalInfo);
                const outputKey = StreamUtils.getOutputStreamName(terminalInfo);
                const session = await currentSession();
                const { target, app } = await this.resolveTerminalTarget(terminalInfo, session);
                if (disconnected) throw new ServiceException("Access ended while the shell was opening.");
                const appId = target.appId;
                const socketStreamInfo: TerminalStrean = {
                    terminalSessionKey: terminalInfo.terminalSessionKey ?? "",
                    inputEvent: streamInputKey,
                    resizeEvent: StreamUtils.getResizeStreamName(terminalInfo),
                    socket,
                    appId,
                };
                if (streamsOfSocket.size >= MAX_TERMINALS)
                    throw new ServiceException("Too many shells are open. Close one, then try again.");
                streamsOfSocket.add(socketStreamInfo);
                const exec = await runtimeClient
                    .exec(target, {
                        command: SHELL,
                        tty: true,
                        stdin: true,
                        columns: terminalInfo.columns,
                        rows: terminalInfo.rows,
                    })
                    .catch((error: unknown) => {
                        streamsOfSocket.delete(socketStreamInfo);
                        throw error;
                    });
                void exec.exited.then(() => streamsOfSocket.delete(socketStreamInfo));
                socketStreamInfo.exec = exec;
                if (socketStreamInfo.closed) {
                    exec.close();
                    return;
                }
                const flow = pauseWhileUnread(exec);
                socketStreamInfo.flow = flow;
                // A character can span two frames.
                const decoder = new StringDecoder("utf8");
                exec.onOutput((chunk) => {
                    if (socketStreamInfo.closed) return;
                    flow.sending(chunk.byteLength);
                    socket.emit(outputKey, decoder.write(chunk));
                });
                void exec.exited.then((exit) => {
                    const message = exitMessage(exit);
                    if (!socketStreamInfo.closed && message) socket.emit(outputKey, message);
                    this.cleanupLogStream(socketStreamInfo);
                });
                socketStreamInfo.inputListener = (data) => {
                    const input = terminalInputZodModel.safeParse(data);
                    if (!input.success || socketStreamInfo.closed) return;
                    if (exec.unsentBytes() > MAX_UNREAD_INPUT_BYTES) revoke();
                    else exec.write(input.data);
                };
                socket.on(streamInputKey, socketStreamInfo.inputListener);
                socketStreamInfo.resizeListener = (size) => {
                    const parsed = terminalSizeZodModel.safeParse(size);
                    if (parsed.success) exec.resize(parsed.data.columns, parsed.data.rows);
                };
                socket.on(socketStreamInfo.resizeEvent ?? "", socketStreamInfo.resizeListener);

                answer({ status: "success" });
                await this.recordOpened(session, app, target.replicaId, socket.id);
            } catch (error) {
                console.error("A shell couldn't start", podInfo, error);
                answer({ status: "error", message: openFailure(error) });
            }
        });

        socket.on("closeTerminal", (podInfo) => {
            const parsed = terminalSetupInfoZodModel.safeParse(podInfo);
            if (!parsed.success) return;
            const terminalInfo = parsed.data;

            const streams = [...streamsOfSocket].find(
                (stream) => stream.terminalSessionKey === terminalInfo.terminalSessionKey,
            );
            if (streams) {
                this.cleanupLogStream(streams);
            }
        });

        socket.on("disconnecting", end);
    }

    private async resolveTerminalTarget(terminalInfo: TerminalSetupInfoModel, session: UserSession) {
        const target = await runtimeClient.target(terminalInfo.replicaId);
        const app = await dataAccess.client.app.findFirst({
            where: { id: target.appId, project: { organizationId: session.organizationId } },
            select: { id: true, projectId: true, environmentId: true },
        });
        if (!app) throw new ApiNotFoundException("Replica not found.");
        await ensureWriteApp({ type: "session", session }, app.id);
        return { target, app };
    }

    /** A shell runs any command in the App, so the Organization's Activity says who opened one, and where. */
    private async recordOpened(session: UserSession, app: OpenedApp, replicaId: string, requestId: string) {
        await dataAccess.client.activityEvent
            .create({
                data: {
                    organizationId: session.organizationId,
                    actorType: "USER",
                    actorId: session.userId,
                    actorName: session.email,
                    action: "app.shell.open",
                    targetType: "app",
                    targetId: app.id,
                    projectId: app.projectId,
                    environmentId: app.environmentId,
                    appId: app.id,
                    outcome: "SUCCESS",
                    summary: `Opened a shell in the Replica ${replicaId}`,
                    requestId,
                },
            })
            .catch((error: unknown) => console.error("A shell's opening could not be recorded in Activity:", error));
    }

    private cleanupLogStream(stream: TerminalStrean) {
        if (stream.closed) return;
        stream.closed = true;
        stream.socket?.emit("terminalClosed", stream.terminalSessionKey);
        if (stream.inputEvent && stream.inputListener) stream.socket?.off(stream.inputEvent, stream.inputListener);
        if (stream.resizeEvent && stream.resizeListener) stream.socket?.off(stream.resizeEvent, stream.resizeListener);
        stream.flow?.stop();
        stream.exec?.close();
    }
}

const terminalService = new TerminalService();
export default terminalService;

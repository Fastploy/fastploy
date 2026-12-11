import { StringDecoder } from "node:string_decoder";
import type { DefaultEventsMap, Socket } from "socket.io";
import * as z from "zod";
import type { AgentExecExit } from "@/shared/agent-protocol/v1/runtime";
import { terminalInputZodModel } from "@/shared/model/server-terminal.model";
import type { UserSession } from "../../shared/model/sim-session.model";
import { type TerminalSetupInfoModel, terminalSetupInfoZodModel } from "../../shared/model/terminal-setup-info.model";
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

type TerminalOpenResult = { status: "success" } | { status: "error"; message: string };

/** What a shell may leave unread before its client, which floods it, loses the socket. */
const MAX_UNREAD_INPUT_BYTES = 1024 * 1024;
/** Open at once on one connection: the dashboard opens one at a time. */
const MAX_TERMINALS = 16;
const terminalSizeZodModel = z.object({
    columns: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
});

function exitMessage(exit: AgentExecExit) {
    if (exit.error) return `\r\n[ERROR] ${exit.error}\r\n`;
    if (exit.oomKilled) return "\r\n[ERROR] The shell was killed: the container ran out of memory.\r\n";
    if (exit.code === 0) return "\r\n[INFO] Terminal session closed\r\n";
    const signal = exit.signal ? ` (${exit.signal})` : "";
    return `\r\n[INFO] The shell exited with code ${exit.code}${signal}\r\n`;
}

export class TerminalService {
    streamTerminal(
        socket: Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, { userSession?: UserSession }>,
    ) {
        console.log("[NEW] Client connected:", socket.id);

        const original = socket.data.userSession;
        if (!original) {
            socket.disconnect(true);
            return;
        }
        const streamsOfSocket = new Set<TerminalStrean>();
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
            let streamOutputKey: string | undefined;
            try {
                const terminalInfo = terminalSetupInfoZodModel.parse(podInfo);
                if (!terminalInfo.terminalSessionKey) {
                    console.warn("terminalSessionKey not provided. Setting as undefined.");
                }
                const streamInputKey = StreamUtils.getInputStreamName(terminalInfo);
                const outputKey = StreamUtils.getOutputStreamName(terminalInfo);
                streamOutputKey = outputKey;
                const target = await this.resolveTerminalTarget(terminalInfo, await currentSession());
                if (disconnected) throw new Error("Access ended while the terminal was opening.");
                const appId = target.appId;
                const socketStreamInfo: TerminalStrean = {
                    terminalSessionKey: terminalInfo.terminalSessionKey ?? "",
                    inputEvent: streamInputKey,
                    resizeEvent: StreamUtils.getResizeStreamName(terminalInfo),
                    socket,
                    appId,
                };
                if (streamsOfSocket.size >= MAX_TERMINALS) throw new Error("Too many terminals are open.");
                streamsOfSocket.add(socketStreamInfo);
                const exec = await runtimeClient
                    .exec(target, {
                        command: [terminalInfo.terminalType === "sh" ? "/bin/sh" : "/bin/bash"],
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
                const flow = pauseWhileUnread(socket, exec);
                socketStreamInfo.flow = flow;
                // A character can span two frames.
                const decoder = new StringDecoder("utf8");
                exec.onOutput((chunk) => {
                    flow.sending(chunk.byteLength);
                    socket.emit(outputKey, decoder.write(chunk));
                });
                void exec.exited.then((exit) => {
                    if (!socketStreamInfo.closed) socket.emit(outputKey, exitMessage(exit));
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
                socket.emit(outputKey, `\r\n[INFO] ${terminalInfo.terminalType} session connected\r\n`);

                console.log(`Client ${socket.id} joined terminal stream for:`);
                console.log(`Input:  ${streamInputKey}`);
                console.log(`Output: ${streamOutputKey}`);
            } catch (error) {
                console.error("Error while initializing terminal session", podInfo, error);
                if (streamOutputKey) socket.emit(streamOutputKey, "\r\n[ERROR] Unable to start terminal session.\r\n");
                answer({ status: "error", message: "Unable to start terminal session." });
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
            select: { id: true },
        });
        if (!app) throw new Error("App not found.");
        await ensureWriteApp({ type: "session", session }, app.id);
        return target;
    }

    private cleanupLogStream(stream: TerminalStrean) {
        if (stream.closed) return;
        stream.closed = true;
        stream.socket?.emit("terminalClosed", stream.terminalSessionKey);
        if (stream.inputEvent && stream.inputListener) stream.socket?.off(stream.inputEvent, stream.inputListener);
        if (stream.resizeEvent && stream.resizeListener) stream.socket?.off(stream.resizeEvent, stream.resizeListener);
        stream.flow?.stop();
        stream.exec?.close();
        console.log(`Stopped terminal stream for ${stream.terminalSessionKey}.`);
    }
}

const terminalService = new TerminalService();
export default terminalService;

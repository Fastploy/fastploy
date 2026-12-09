import type { DefaultEventsMap, Socket } from "socket.io";
import * as z from "zod";
import type { AgentExecExit } from "@/shared/agent-protocol/v1/runtime";
import { CatchUtils } from "@/shared/utils/catch.utils";
import type { UserSession } from "../../shared/model/sim-session.model";
import { type TerminalSetupInfoModel, terminalSetupInfoZodModel } from "../../shared/model/terminal-setup-info.model";
import { StreamUtils } from "../../shared/utils/stream.utils";
import dataAccess from "../adapters/db.client";
import userSessionService from "../auth/user-session.service";
import runtimeClient, { type RuntimeExec } from "../runtime/runtime-client";
import { toWebHeaders } from "../utils/http-headers.utils";
import { ensureWriteApp } from "../utils/shared-authorization.utils";

interface TerminalStrean {
    terminalSessionKey: string;
    exec?: RuntimeExec;
    inputEvent?: string;
    inputListener?: (data: string) => void;
    resizeEvent?: string;
    resizeListener?: (size: unknown) => void;
    socket?: Socket;
    closed?: boolean;
    appId?: string;
}

type TerminalOpenResult = { status: "success" } | { status: "error"; message: string };

const MAX_QUEUED_INPUT_BYTES = 64 * 1024;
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

/** A flooding client loses the socket. */
function createInputListener(stream: TerminalStrean, authorize: () => Promise<unknown>, revoke: () => void) {
    let pendingInput = Promise.resolve();
    let queuedBytes = 0;
    return (data: string) => {
        if (typeof data !== "string" || data.length > MAX_QUEUED_INPUT_BYTES) return;
        queuedBytes += data.length;
        if (queuedBytes > MAX_QUEUED_INPUT_BYTES) {
            revoke();
            return;
        }
        pendingInput = pendingInput
            .then(async () => {
                await authorize();
                queuedBytes -= data.length;
                if (!stream.closed) stream.exec?.write(data);
            })
            .catch(revoke);
    };
}

export class TerminalService {
    streamTerminal(
        socket: Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, { userSession?: UserSession }>,
    ) {
        console.log("[NEW] Client connected:", socket.id);

        const streamsOfSocket: TerminalStrean[] = [];

        let disconnected = false;
        const original = socket.data.userSession;
        const headers = toWebHeaders(socket.request.headers);
        const refresh = async (appId?: string) => {
            const session = await userSessionService.getFromHeaders(headers, { recheck: true });
            if (
                disconnected ||
                !session ||
                session.userId !== original?.userId ||
                session.organizationId !== original.organizationId
            ) {
                throw new Error("Unauthorized");
            }
            if (appId) await ensureWriteApp({ type: "session", session }, appId);
            return session;
        };
        let checking = false;
        const revoke = () => {
            disconnected = true;
            clearInterval(recheck);
            for (const item of streamsOfSocket) this.cleanupLogStream(item);
            socket.disconnect(true);
        };
        const recheckAccess = async () => {
            if (checking) return;
            checking = true;
            try {
                const session = await refresh();
                for (const item of streamsOfSocket)
                    if (!item.closed && item.appId) await ensureWriteApp({ type: "session", session }, item.appId);
            } catch {
                revoke();
            } finally {
                checking = false;
            }
        };
        const recheck = setInterval(
            () =>
                CatchUtils.detach(
                    recheckAccess(),
                    `[Terminal] Closing socket ${socket.id} after it lost access failed`,
                ),
            5_000,
        );
        if (typeof recheck === "object") recheck.unref();

        socket.on("openTerminal", async (podInfo, acknowledge?: (result: TerminalOpenResult) => void) => {
            if (typeof acknowledge !== "function") acknowledge = undefined;
            let streamOutputKey: string | undefined;
            try {
                const terminalInfo = terminalSetupInfoZodModel.parse(podInfo);
                if (!terminalInfo.terminalSessionKey) {
                    console.warn("terminalSessionKey not provided. Setting as undefined.");
                }
                const streamInputKey = StreamUtils.getInputStreamName(terminalInfo);
                const outputKey = StreamUtils.getOutputStreamName(terminalInfo);
                streamOutputKey = outputKey;
                const session = await refresh();
                const target = await this.resolveTerminalTarget(terminalInfo, session);
                const appId = target.appId;
                const socketStreamInfo: TerminalStrean = {
                    terminalSessionKey: terminalInfo.terminalSessionKey ?? "",
                    inputEvent: streamInputKey,
                    resizeEvent: StreamUtils.getResizeStreamName(terminalInfo),
                    socket,
                    appId,
                };
                streamsOfSocket.push(socketStreamInfo);
                const exec = await runtimeClient.exec(target, {
                    command: [terminalInfo.terminalType === "sh" ? "/bin/sh" : "/bin/bash"],
                    tty: true,
                    stdin: true,
                    columns: terminalInfo.columns,
                    rows: terminalInfo.rows,
                });
                socketStreamInfo.exec = exec;
                if (socketStreamInfo.closed) {
                    exec.close();
                    return;
                }
                exec.onOutput((chunk) => socket.emit(outputKey, chunk.toString()));
                void exec.exited.then((exit) => {
                    if (!socketStreamInfo.closed) socket.emit(outputKey, exitMessage(exit));
                    this.cleanupLogStream(socketStreamInfo);
                });
                socketStreamInfo.inputListener = createInputListener(socketStreamInfo, () => refresh(appId), revoke);
                socket.on(streamInputKey, socketStreamInfo.inputListener);
                socketStreamInfo.resizeListener = (size) => {
                    const parsed = terminalSizeZodModel.safeParse(size);
                    if (parsed.success) exec.resize(parsed.data.columns, parsed.data.rows);
                };
                socket.on(socketStreamInfo.resizeEvent ?? "", socketStreamInfo.resizeListener);

                acknowledge?.({ status: "success" });
                socket.emit(outputKey, `\r\n[INFO] ${terminalInfo.terminalType} session connected\r\n`);

                console.log(`Client ${socket.id} joined terminal stream for:`);
                console.log(`Input:  ${streamInputKey}`);
                console.log(`Output: ${streamOutputKey}`);
            } catch (error) {
                console.error("Error while initializing terminal session", podInfo, error);
                if (streamOutputKey) socket.emit(streamOutputKey, "\r\n[ERROR] Unable to start terminal session.\r\n");
                acknowledge?.({ status: "error", message: "Unable to start terminal session." });
            }
        });

        socket.on("closeTerminal", (podInfo) => {
            const parsed = terminalSetupInfoZodModel.safeParse(podInfo);
            if (!parsed.success) return;
            const terminalInfo = parsed.data;

            const streams = streamsOfSocket.find(
                (stream) => stream.terminalSessionKey === terminalInfo.terminalSessionKey,
            );
            if (streams) {
                this.cleanupLogStream(streams);
            }
        });

        socket.on("disconnecting", () => {
            disconnected = true;
            clearInterval(recheck);
            for (const stream of streamsOfSocket) {
                this.cleanupLogStream(stream);
            }
        });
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
        stream.exec?.close();
        console.log(`Stopped terminal stream for ${stream.terminalSessionKey}.`);
    }
}

const terminalService = new TerminalService();
export default terminalService;

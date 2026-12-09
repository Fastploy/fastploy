import type { DefaultEventsMap, Socket } from "socket.io";
import type { RawData, WebSocket } from "ws";
import { terminalInputZodModel, terminalResizeZodModel } from "@/shared/model/server-terminal.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import userSessionService from "../auth/user-session.service";
import { toWebHeaders } from "../utils/http-headers.utils";
import { ensureOrgAdmin } from "../utils/shared-authorization.utils";
import serverTerminalService from "./server-terminal.service";
import { TerminalRecording } from "./server-terminal-recording.utils";

const IDLE_MS = 15 * 60_000;
const MAX_MS = 4 * 3_600_000;
const PAIR_MS = 60_000;
const RECHECK_MS = 30_000;

type BrowserSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, { userSession?: UserSession }>;

type Session = {
    id: string;
    browser?: BrowserSocket;
    agent?: WebSocket;
    user?: UserSession;
    recording: TerminalRecording;
    timers: ReturnType<typeof setTimeout>[];
    idle?: ReturnType<typeof setTimeout>;
    ended: boolean;
};

/** One control-plane process holds every session, like the Agent gateway. */
class ServerTerminalBridge {
    private readonly sessions = new Map<string, Session>();

    async connectAgent(connection: WebSocket, nodeId: string, sessionId: string) {
        const accepted = await serverTerminalService.activate(nodeId, sessionId).catch(() => false);
        if (!accepted) {
            connection.close(1008, "Not found");
            return;
        }
        const session = this.session(sessionId);
        session.agent = connection;
        connection.on("message", (data: RawData) => this.output(session, data));
        connection.on("close", () => void this.end(session, "The Server closed the terminal."));
        this.startWhenPaired(session);
    }

    serveBrowser(socket: BrowserSocket) {
        socket.once("attach", async (payload: unknown, acknowledge?: (result: object) => void) => {
            const sessionId = (payload as { sessionId?: unknown })?.sessionId;
            const user = socket.data.userSession;
            if (
                typeof sessionId !== "string" ||
                !user ||
                !(await serverTerminalService.browserMayAttach(sessionId, user))
            ) {
                acknowledge?.({ status: "error", message: "This terminal session is over. Open a new one." });
                socket.disconnect(true);
                return;
            }
            const session = this.session(sessionId);
            session.browser = socket;
            session.user = user;
            socket.on("input", (data: unknown) => this.input(session, data));
            socket.on("resize", (size: unknown) => this.resize(session, size));
            socket.on("disconnect", () => void this.end(session, "The browser closed the terminal."));
            acknowledge?.({ status: "success" });
            this.startWhenPaired(session);
        });
    }

    private session(id: string) {
        const existing = this.sessions.get(id);
        if (existing) return existing;
        const session: Session = { id, recording: new TerminalRecording(), timers: [], ended: false };
        session.timers.push(
            setTimeout(
                () =>
                    void this.end(
                        session,
                        session.agent ? "The browser did not attach." : "The Server did not connect.",
                    ),
                PAIR_MS,
            ),
        );
        this.sessions.set(id, session);
        return session;
    }

    private startWhenPaired(session: Session) {
        if (!session.browser || !session.agent) return;
        for (const timer of session.timers) clearTimeout(timer);
        session.timers = [
            setTimeout(() => void this.end(session, "The session reached its four-hour limit."), MAX_MS),
            setInterval(() => void this.recheck(session), RECHECK_MS),
        ];
        this.touch(session);
        session.browser.emit("connected");
    }

    private touch(session: Session) {
        if (session.idle) clearTimeout(session.idle);
        session.idle = setTimeout(() => void this.end(session, "The session was idle for 15 minutes."), IDLE_MS);
    }

    private output(session: Session, data: RawData) {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
        session.recording.add(chunk);
        session.browser?.emit("output", chunk);
    }

    private input(session: Session, data: unknown) {
        const parsed = terminalInputZodModel.safeParse(data);
        if (!parsed.success || session.agent?.readyState !== 1) return;
        this.touch(session);
        session.agent.send(JSON.stringify({ type: "input", data: parsed.data }));
    }

    private resize(session: Session, size: unknown) {
        const parsed = terminalResizeZodModel.safeParse(size);
        if (!parsed.success || session.agent?.readyState !== 1) return;
        session.recording.resize(parsed.data.cols, parsed.data.rows);
        session.agent.send(JSON.stringify({ type: "resize", ...parsed.data }));
    }

    private async recheck(session: Session) {
        const user = session.user;
        if (!user || !session.browser) return;
        try {
            const current = await userSessionService.getFromHeaders(toWebHeaders(session.browser.request.headers), {
                recheck: true,
            });
            if (!current || current.userId !== user.userId || current.organizationId !== user.organizationId) {
                throw new Error("Signed out");
            }
            ensureOrgAdmin({ type: "session", session: current });
        } catch {
            await this.end(session, "Your access to this Organization changed.");
        }
    }

    async end(session: Session, reason: string) {
        if (session.ended) return;
        session.ended = true;
        this.sessions.delete(session.id);
        for (const timer of session.timers) clearTimeout(timer);
        if (session.idle) clearTimeout(session.idle);
        session.browser?.emit("ended", reason);
        session.browser?.disconnect(true);
        session.agent?.close(1000, "Session ended");
        const started = !!(session.browser && session.agent);
        await serverTerminalService
            .finish(session.id, reason, started ? session.recording.result() : null)
            .catch((error) => console.error(`[ServerTerminal] Session ${session.id} not recorded as ended.`, error));
    }
}

const serverTerminalBridge = new ServerTerminalBridge();
export default serverTerminalBridge;

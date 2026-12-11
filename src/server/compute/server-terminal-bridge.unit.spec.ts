import { EventEmitter } from "node:events";

const mocks = vi.hoisted(() => ({
    activate: vi.fn(),
    browserMayAttach: vi.fn(),
    finish: vi.fn(),
    getFromHeaders: vi.fn(),
}));

vi.mock("./server-terminal.service", () => ({
    default: { activate: mocks.activate, browserMayAttach: mocks.browserMayAttach, finish: mocks.finish },
}));
vi.mock("../auth/user-session.service", () => ({ default: { getFromHeaders: mocks.getFromHeaders } }));

import { recheckTerminals } from "../utils/stream-access.utils";
import serverTerminalBridge from "./server-terminal-bridge";

/** Past what either side may leave unread. */
const FLOOD_BYTES = 1024 * 1024 + 1;

const user = { userId: "user-1", email: "admin@example.com", organizationId: "org-1", organizationRole: "admin" };

type Handler = (...args: unknown[]) => unknown;

function fakeBrowser(userSession: typeof user | null = user) {
    const handlers = new Map<string, Handler>();
    const socket = {
        conn: new EventEmitter(),
        data: { userSession: userSession ?? undefined },
        request: { headers: { cookie: "session=1" } },
        emit: vi.fn(),
        disconnect: vi.fn(),
        on: (event: string, handler: Handler) => handlers.set(event, handler),
        once: (event: string, handler: Handler) => handlers.set(event, handler),
        receive: async (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
    };
    return socket;
}

function fakeAgent() {
    const handlers = new Map<string, Handler>();
    return {
        readyState: 1,
        bufferedAmount: 0,
        pause: vi.fn(),
        resume: vi.fn(),
        send: vi.fn(),
        close: vi.fn(),
        on: (event: string, handler: Handler) => handlers.set(event, handler),
        listens: (event: string) => handlers.has(event),
        receive: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
    };
}

type FakeAgent = ReturnType<typeof fakeAgent>;
type FakeBrowser = ReturnType<typeof fakeBrowser>;

async function pair(sessionId = crypto.randomUUID()) {
    const agent = fakeAgent();
    const browser = fakeBrowser();
    await serverTerminalBridge.connectAgent(agent as never, "node-1", sessionId);
    const acknowledge = vi.fn();
    serverTerminalBridge.serveBrowser(browser as never);
    await browser.receive("attach", { sessionId }, acknowledge);
    return { sessionId, agent, browser, acknowledge };
}

const sent = (agent: FakeAgent) => agent.send.mock.calls.map(([message]) => JSON.parse(message as string));
const emitted = (browser: FakeBrowser, event: string) =>
    browser.emit.mock.calls.filter(([name]) => name === event).map(([, value]) => value);

describe("ServerTerminalBridge", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        mocks.activate.mockResolvedValue(true);
        mocks.browserMayAttach.mockResolvedValue(true);
        mocks.finish.mockResolvedValue(undefined);
        mocks.getFromHeaders.mockResolvedValue(user);
    });

    afterEach(() => vi.useRealTimers());

    it("relays between the browser and the Server, records the output, and ends both sides once", async () => {
        const { sessionId, agent, browser, acknowledge } = await pair();
        expect(mocks.activate).toHaveBeenCalledWith("node-1", sessionId);
        expect(acknowledge).toHaveBeenCalledWith({ status: "success" });
        expect(emitted(browser, "connected")).toHaveLength(1);

        await browser.receive("resize", { cols: 120, rows: 40 });
        await browser.receive("input", "ls\r");
        agent.receive("message", Buffer.from("file.txt\r\n"));
        agent.receive("message", [Buffer.from("root@"), Buffer.from("server# ")]);
        expect(sent(agent)).toEqual([
            { type: "resize", cols: 120, rows: 40 },
            { type: "input", data: "ls\r" },
        ]);
        expect(emitted(browser, "output").map(String)).toEqual(["file.txt\r\n", "root@server# "]);

        await browser.receive("disconnect");
        agent.receive("close");

        expect(agent.close).toHaveBeenCalledWith(1000, "Session ended");
        expect(browser.disconnect).toHaveBeenCalledWith(true);
        expect(mocks.finish).toHaveBeenCalledTimes(1);
        const [endedId, reason, recording] = mocks.finish.mock.calls[0];
        expect([endedId, reason]).toEqual([sessionId, "The browser closed the terminal."]);
        const [header, ...events] = recording.text
            .trimEnd()
            .split("\n")
            .map((line: string) => JSON.parse(line));
        expect(header).toMatchObject({ width: 120, height: 40 });
        expect(events.map(([, type, text]: unknown[]) => [type, text])).toEqual([
            ["o", "file.txt\r\n"],
            ["o", "root@server# "],
        ]);
    });

    it("ignores input it cannot read and input for a closed Server connection", async () => {
        const { agent, browser } = await pair();
        await browser.receive("input", { not: "text" });
        await browser.receive("resize", { cols: 0, rows: 40 });
        agent.readyState = 3;
        await browser.receive("input", "ls\r");
        expect(agent.send).not.toHaveBeenCalled();
    });

    it("turns away a stream for a session that is not the Server's pending one", async () => {
        const agent = fakeAgent();
        mocks.activate.mockResolvedValueOnce(false);
        await serverTerminalBridge.connectAgent(agent as never, "node-1", "session-1");
        mocks.activate.mockRejectedValueOnce(new Error("database down"));
        await serverTerminalBridge.connectAgent(agent as never, "node-1", "session-1");

        expect(mocks.activate).toHaveBeenCalledTimes(2);
        expect(agent.close.mock.calls).toEqual(Array(2).fill([1008, "Not found"]));
    });

    it("turns away a browser that is not signed in or does not own a live session", async () => {
        for (const [browser, payload] of [
            [fakeBrowser(null), { sessionId: "session-1" }],
            [fakeBrowser(), { sessionId: 7 }],
            [fakeBrowser(), undefined],
        ] as const) {
            const acknowledge = vi.fn();
            serverTerminalBridge.serveBrowser(browser as never);
            await browser.receive("attach", payload, acknowledge);
            expect(acknowledge).toHaveBeenCalledWith({
                status: "error",
                message: "This terminal session is over. Open a new one.",
            });
            expect(browser.disconnect).toHaveBeenCalledWith(true);
        }
        mocks.browserMayAttach.mockResolvedValue(false);
        const refused = fakeBrowser();
        serverTerminalBridge.serveBrowser(refused as never);
        await refused.receive("attach", { sessionId: "session-1" });
        expect(mocks.browserMayAttach).toHaveBeenCalledWith("session-1", user);
        expect(refused.disconnect).toHaveBeenCalledWith(true);
    });

    it("answers nobody when a browser sends something else in the acknowledgement's place", async () => {
        const refused = fakeBrowser(null);
        serverTerminalBridge.serveBrowser(refused as never);
        await refused.receive("attach", {}, "acknowledge");
        expect(refused.disconnect).toHaveBeenCalledWith(true);

        const browser = fakeBrowser();
        serverTerminalBridge.serveBrowser(browser as never);
        await browser.receive("attach", { sessionId: crypto.randomUUID() }, { not: "a function" });
        expect(browser.disconnect).not.toHaveBeenCalled();
        await browser.receive("disconnect");
    });

    it("turns a browser away when its session cannot be checked", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.browserMayAttach.mockRejectedValue(new Error("database down"));
        const browser = fakeBrowser();
        serverTerminalBridge.serveBrowser(browser as never);
        await browser.receive("attach", { sessionId: "session-1" });
        expect(browser.disconnect).toHaveBeenCalledWith(true);
        expect(error).toHaveBeenCalledOnce();
        error.mockRestore();
    });

    it("reads the Server no faster than the browser takes its output", async () => {
        const { agent, browser } = await pair();
        agent.receive("message", Buffer.alloc(FLOOD_BYTES));
        expect(agent.pause).toHaveBeenCalledOnce();
        expect(agent.resume).not.toHaveBeenCalled();
        browser.conn.emit("drain");
        expect(agent.resume).toHaveBeenCalledOnce();
        await browser.receive("disconnect");
        expect(browser.conn.listenerCount("drain")).toBe(0);
    });

    it("ends a session whose Server stopped reading what the browser sends", async () => {
        const { sessionId, agent, browser } = await pair();
        agent.bufferedAmount = FLOOD_BYTES;
        await browser.receive("input", "x");
        expect(agent.send).not.toHaveBeenCalled();
        expect(mocks.finish).toHaveBeenCalledWith(
            sessionId,
            expect.stringContaining("stopped reading"),
            expect.anything(),
        );
    });

    it("survives a connection that breaks the protocol", async () => {
        const { agent } = await pair();
        expect(() => agent.receive("error", new RangeError("Max payload size exceeded"))).not.toThrow();
        expect(agent.listens("error")).toBe(true);
    });

    it("gives up when the other side does not connect within a minute", async () => {
        const agent = fakeAgent();
        await serverTerminalBridge.connectAgent(agent as never, "node-1", "waiting-for-browser");
        const browser = fakeBrowser();
        serverTerminalBridge.serveBrowser(browser as never);
        await browser.receive("attach", { sessionId: "waiting-for-server" });

        await vi.advanceTimersByTimeAsync(60_000);

        expect(mocks.finish.mock.calls).toEqual([
            ["waiting-for-browser", "The browser did not attach.", null],
            ["waiting-for-server", "The Server did not connect.", null],
        ]);
        expect(emitted(browser, "ended")).toEqual(["The Server did not connect."]);
        expect(agent.close).toHaveBeenCalledWith(1000, "Session ended");
    });

    it("ends after fifteen minutes without typing, counting from the last keystroke", async () => {
        const { sessionId, browser } = await pair();
        await vi.advanceTimersByTimeAsync(14 * 60_000);
        await browser.receive("input", "uptime\r");
        await vi.advanceTimersByTimeAsync(14 * 60_000);
        expect(mocks.finish).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(mocks.finish).toHaveBeenCalledWith(sessionId, "The session was idle for 15 minutes.", expect.anything());
        expect(emitted(browser, "ended")).toEqual(["The session was idle for 15 minutes."]);
    });

    it("ends after four hours even while someone types", async () => {
        const { sessionId, browser } = await pair();
        for (let minute = 0; minute < 240; minute += 10) {
            await browser.receive("input", " ");
            await vi.advanceTimersByTimeAsync(10 * 60_000);
        }
        expect(mocks.finish).toHaveBeenCalledWith(
            sessionId,
            "The session reached its four-hour limit.",
            expect.anything(),
        );
    });

    it("ends within 5 seconds of the owner signing out, and at once when their role changed", async () => {
        const signedOut = await pair();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.getFromHeaders).toHaveBeenCalledWith(expect.any(Headers), { recheck: true });
        expect(mocks.finish).not.toHaveBeenCalled();

        mocks.getFromHeaders.mockResolvedValue(undefined);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.finish).toHaveBeenCalledWith(
            signedOut.sessionId,
            "Your access to this Organization changed.",
            expect.anything(),
        );

        mocks.getFromHeaders.mockResolvedValue({ ...user, organizationRole: "member" });
        const demoted = await pair();
        recheckTerminals("org-1");
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.finish).toHaveBeenLastCalledWith(
            demoted.sessionId,
            "Your access to this Organization changed.",
            expect.anything(),
        );
    });

    it("logs a session it could not mark as ended", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.finish.mockRejectedValue(new Error("database down"));
        const { sessionId, browser } = await pair();
        await browser.receive("disconnect");
        expect(error).toHaveBeenCalledWith(
            `[ServerTerminal] Session ${sessionId} not recorded as ended.`,
            expect.any(Error),
        );
        error.mockRestore();
    });
});

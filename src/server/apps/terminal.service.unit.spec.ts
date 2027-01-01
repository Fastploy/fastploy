import { EventEmitter } from "node:events";

const mocks = vi.hoisted(() => ({
    freshSession: vi.fn(),
    appFindFirst: vi.fn(),
    ensureWriteApp: vi.fn(),
    target: vi.fn(),
    exec: vi.fn(),
    activity: vi.fn(),
}));
vi.mock("../auth/user-session.service", () => ({ default: { getFromHeaders: mocks.freshSession } }));
vi.mock("../adapters/db.client", () => ({
    default: { client: { app: { findFirst: mocks.appFindFirst }, activityEvent: { create: mocks.activity } } },
}));
vi.mock("../utils/shared-authorization.utils", () => ({ ensureWriteApp: mocks.ensureWriteApp }));
vi.mock("../runtime/runtime-client", () => ({ default: { target: mocks.target, exec: mocks.exec } }));

import type { Socket } from "socket.io";
import type { AgentExecExit } from "@/shared/agent-protocol/v1/runtime";
import { ApiNotFoundException, ServerOfflineException } from "@/shared/model/service.exception.model";
import type { UserSession } from "../../shared/model/sim-session.model";
import { recheckTerminals } from "../utils/stream-access.utils";
import { TerminalService } from "./terminal.service";

const session: UserSession = {
    userId: "user-1",
    email: "member@example.com",
    organizationId: "organization-1",
    organizationRole: "member",
    platformRole: undefined,
};
const target = { replicaId: "r-web1", appId: "app-1", environmentId: "environment-1", serverId: "server-1" };

function fakeExec() {
    let output: ((data: Buffer, stream: "stdout" | "stderr") => void) | undefined;
    let exit: (value: AgentExecExit) => void = () => undefined;
    const exec = {
        onOutput: vi.fn((listener: typeof output) => {
            output = listener;
        }),
        write: vi.fn(),
        unsentBytes: vi.fn(() => 0),
        resize: vi.fn(),
        closeStdin: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        close: vi.fn(),
        exited: new Promise<AgentExecExit>((resolve) => {
            exit = resolve;
        }),
    };
    return {
        exec,
        print: (text: string) => output?.(Buffer.from(text), "stdout"),
        exit: (value: AgentExecExit) => exit(value),
    };
}

function fakeSocket() {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const socket = {
        id: "socket-1",
        conn: new EventEmitter(),
        request: { headers: {} },
        data: { userSession: session },
        disconnect: vi.fn(),
        on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler)),
        off: vi.fn((event: string) => handlers.delete(event)),
        emit: vi.fn(),
    };
    return { socket, handlers, call: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args) };
}

const open = () => ({
    replicaId: "r-web1",
    terminalSessionKey: "session-1",
    columns: 120,
    rows: 40,
});

describe("TerminalService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.freshSession.mockResolvedValue(session);
        mocks.target.mockResolvedValue(target);
        mocks.appFindFirst.mockResolvedValue({ id: "app-1", projectId: "project-1", environmentId: "environment-1" });
        mocks.activity.mockResolvedValue({});
        mocks.ensureWriteApp.mockResolvedValue(undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
    });
    afterEach(() => vi.useRealTimers());

    it("opens the image's bash, else its sh, on the Replica with a TTY of the browser's size, and records who did", async () => {
        const { exec, print } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        const acknowledge = vi.fn();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open(), acknowledge);

        expect(mocks.appFindFirst).toHaveBeenCalledWith({
            where: { id: "app-1", project: { organizationId: "organization-1" } },
            select: { id: true, projectId: true, environmentId: true },
        });
        expect(mocks.exec).toHaveBeenCalledWith(target, {
            command: ["/bin/sh", "-c", "if command -v bash >/dev/null 2>&1; then exec bash; fi; exec sh"],
            tty: true,
            stdin: true,
            columns: 120,
            rows: 40,
        });
        expect(acknowledge).toHaveBeenCalledWith({ status: "success" });
        expect(mocks.activity).toHaveBeenCalledWith({
            data: expect.objectContaining({
                organizationId: "organization-1",
                actorType: "USER",
                actorId: "user-1",
                actorName: "member@example.com",
                action: "app.shell.open",
                targetType: "app",
                targetId: "app-1",
                projectId: "project-1",
                environmentId: "environment-1",
                appId: "app-1",
                outcome: "SUCCESS",
                summary: "Opened a shell in the Replica r-web1",
            }),
        });
        // Only what the shell prints: no banner of Fastploy's own.
        expect(socket.emit).not.toHaveBeenCalled();
        print("$ ");
        expect(socket.emit).toHaveBeenCalledWith("session-1_output", "$ ");
    });

    it.each([
        [
            "the Replica is gone",
            new ApiNotFoundException("Replica not found."),
            "This Replica is no longer running. Open the shell again.",
        ],
        [
            "its Server doesn't answer",
            new ServerOfflineException("offline"),
            "The Replica's Server isn't answering. Try again in a moment.",
        ],
        ["anything else fails", new Error("socket hang up"), "The shell couldn't start. Try again."],
    ])("says why a shell didn't open when %s, and records nothing", async (_case, error, message) => {
        mocks.exec.mockRejectedValue(error);
        const { socket, call } = fakeSocket();
        const acknowledge = vi.fn();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open(), acknowledge);
        expect(acknowledge).toHaveBeenCalledWith({ status: "error", message });
        expect(mocks.activity).not.toHaveBeenCalled();
    });

    it("says what else stopped a shell from starting, as a container that is restarting", async () => {
        const { exec, exit } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());
        exit({ code: -1, signal: null, oomKilled: false, error: "The command could not run: task r-web1 not found" });
        await vi.waitFor(() =>
            expect(socket.emit).toHaveBeenCalledWith(
                "session-1_output",
                "\r\n\x1b[31mThe command could not run: task r-web1 not found\x1b[0m\r\n",
            ),
        );
    });

    it("says an image without /bin/sh has no shell", async () => {
        const { exec, exit } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());
        exit({
            code: -1,
            signal: null,
            oomKilled: false,
            error: "The command could not run: no such file or directory",
        });
        await vi.waitFor(() =>
            expect(socket.emit).toHaveBeenCalledWith(
                "session-1_output",
                "\r\n\x1b[31mThis App's image has no shell: a shell needs /bin/sh in the image.\x1b[0m\r\n",
            ),
        );
    });

    it("refuses a Replica of another Organization's App before any exec", async () => {
        mocks.appFindFirst.mockResolvedValue(null);
        const { socket, call } = fakeSocket();
        const acknowledge = vi.fn();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open(), acknowledge);
        expect(mocks.exec).not.toHaveBeenCalled();
        expect(acknowledge).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    });

    it.each([null, { userId: "user-1", organizationId: "other-org" }])(
        "refuses a revoked or switched session",
        async (fresh) => {
            mocks.freshSession.mockResolvedValue(fresh);
            const { socket, call } = fakeSocket();
            const acknowledge = vi.fn();
            new TerminalService().streamTerminal(socket as unknown as Socket);
            await call("openTerminal", open(), acknowledge);
            expect(mocks.exec).not.toHaveBeenCalled();
            expect(acknowledge).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
        },
    );

    it("writes authorized input in order, resizes the TTY, and says how the shell exited", async () => {
        const { exec, exit } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());

        call("session-1_input", "ls");
        call("session-1_input", "\r");
        expect(exec.write.mock.calls).toEqual([["ls"], ["\r"]]);
        call("session-1_resize", { columns: 100, rows: 30 });
        call("session-1_resize", { columns: 0, rows: "x" });
        expect(exec.resize.mock.calls).toEqual([[100, 30]]);

        exit({ code: 130, signal: "SIGINT", oomKilled: false, error: null });
        await vi.waitFor(() =>
            expect(socket.emit).toHaveBeenCalledWith(
                "session-1_output",
                "\r\n\x1b[2mThe shell exited with code 130 (SIGINT).\x1b[0m\r\n",
            ),
        );
        expect(socket.emit).toHaveBeenCalledWith("terminalClosed", "session-1");
        expect(exec.close).toHaveBeenCalled();
    });

    it("says the container ran out of memory when the kernel killed the shell for it", async () => {
        const { exec, exit } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());

        exit({ code: 137, signal: "SIGKILL", oomKilled: true, error: null });
        await vi.waitFor(() =>
            expect(socket.emit).toHaveBeenCalledWith(
                "session-1_output",
                "\r\n\x1b[31mThe shell was killed: the container ran out of memory.\x1b[0m\r\n",
            ),
        );
    });

    it("writes every key at once and in order, however long an access check takes", async () => {
        vi.useFakeTimers();
        const { exec } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());
        mocks.freshSession.mockReturnValue(new Promise(() => undefined));
        await vi.advanceTimersByTimeAsync(5_000);
        const checks = mocks.freshSession.mock.calls.length;

        const typed = [..."psql --command 'select 1'\r"];
        for (const key of typed) call("session-1_input", key);

        expect(exec.write.mock.calls.map(([data]) => data)).toEqual(typed);
        expect(mocks.freshSession).toHaveBeenCalledTimes(checks);
        call("disconnecting");
    });

    it("drops the client once the shell reads too slowly for what it sends", async () => {
        const { exec } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());
        call("session-1_input", { not: "text" });
        expect(socket.disconnect).not.toHaveBeenCalled();
        exec.unsentBytes.mockReturnValue(1024 * 1024 + 1);
        call("session-1_input", "x");
        expect(exec.write).not.toHaveBeenCalled();
        expect(socket.disconnect).toHaveBeenCalledWith(true);
    });

    it("reads the shell no faster than the browser takes its output", async () => {
        const { exec, print } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());
        print("x".repeat(1024 * 1024));
        expect(exec.pause).not.toHaveBeenCalled();
        print("x");
        expect(exec.pause).toHaveBeenCalledOnce();
        expect(exec.resume).not.toHaveBeenCalled();
        socket.conn.emit("drain");
        expect(exec.resume).toHaveBeenCalledOnce();
        call("disconnecting");
        expect(socket.conn.listenerCount("drain")).toBe(0);
    });

    it("opens at most 16 terminals on one connection, and another once one ended", async () => {
        const shells = Array.from({ length: 17 }, () => fakeExec());
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        const openOne = async (key: string) => {
            const acknowledge = vi.fn();
            await call("openTerminal", { ...open(), terminalSessionKey: key }, acknowledge);
            return acknowledge.mock.calls[0]?.[0].status;
        };
        mocks.exec.mockReset().mockRejectedValueOnce(new Error("The Server cannot be reached."));
        await expect(openOne("failed")).resolves.toBe("error");
        for (const { exec } of shells) mocks.exec.mockResolvedValueOnce(exec);
        for (let count = 0; count < 16; count++) await expect(openOne(`s-${count}`)).resolves.toBe("success");
        expect(socket.conn.listenerCount("drain")).toBe(1);
        const [slow, fast] = shells;
        assert.isDefined(slow);
        assert.isDefined(fast);
        slow.print("x".repeat(1024 * 1024 + 1));
        fast.print("y");
        expect(slow.exec.pause).toHaveBeenCalledOnce();
        expect(fast.exec.pause).not.toHaveBeenCalled();
        socket.conn.emit("drain");
        expect(slow.exec.resume).toHaveBeenCalledOnce();
        expect(fast.exec.resume).not.toHaveBeenCalled();
        await expect(openOne("s-16")).resolves.toBe("error");
        expect(mocks.exec).toHaveBeenCalledTimes(17);

        shells[0]?.exit({ code: 0, signal: null, oomKilled: false, error: null });
        await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledWith("terminalClosed", "s-0"));
        await expect(openOne("s-17")).resolves.toBe("success");
        expect(socket.conn.listenerCount("drain")).toBe(1);
        call("disconnecting");
        expect(socket.conn.listenerCount("drain")).toBe(0);
        socket.emit.mockClear();
        fast.print("late output");
        expect(socket.emit).not.toHaveBeenCalled();
    });

    it("closes the exec stream when the client closes the terminal or goes away", async () => {
        const first = fakeExec();
        mocks.exec.mockResolvedValue(first.exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());
        call("closeTerminal", { replicaId: "r-web1", terminalSessionKey: "session-1" });
        expect(first.exec.close).toHaveBeenCalled();

        const late = fakeExec();
        let connect: (value: typeof late.exec) => void = () => undefined;
        mocks.exec.mockReturnValue(new Promise((resolve) => (connect = resolve)));
        const acknowledge = vi.fn();
        const opening = call("openTerminal", { ...open(), terminalSessionKey: "session-2" }, acknowledge);
        await vi.waitFor(() => expect(mocks.exec).toHaveBeenCalledTimes(2));
        call("disconnecting");
        connect(late.exec);
        await opening;
        expect(late.exec.close).toHaveBeenCalled();
        expect(acknowledge).not.toHaveBeenCalled();
    });

    const losses = {
        "signed out": () => mocks.freshSession.mockResolvedValue(null),
        "switched to another Organization": () =>
            mocks.freshSession.mockResolvedValue({ userId: "user-1", organizationId: "organization-2" }),
        "lost the role or left the Project": () => mocks.ensureWriteApp.mockRejectedValue(new Error("Forbidden")),
        "cannot be checked": () => mocks.freshSession.mockRejectedValue(new Error("database down")),
    };

    it.each(Object.entries(losses))("closes an open terminal within 5 seconds once its person %s", async (_, lose) => {
        vi.useFakeTimers();
        const { exec } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());
        lose();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(socket.disconnect).toHaveBeenCalledWith(true);
        expect(exec.close).toHaveBeenCalled();
        call("session-1_input", "ls\r");
        expect(exec.write).not.toHaveBeenCalled();
        call("disconnecting");
    });

    it("closes an open terminal at once when its Organization changed and the person lost access", async () => {
        const { exec } = fakeExec();
        mocks.exec.mockResolvedValue(exec);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        await call("openTerminal", open());
        mocks.ensureWriteApp.mockRejectedValue(new Error("Forbidden"));
        recheckTerminals("organization-1");
        await vi.waitFor(() => expect(socket.disconnect).toHaveBeenCalledWith(true));
        expect(exec.close).toHaveBeenCalled();
    });

    it("opens no shell for a person who lost access while the terminal was opening", async () => {
        const lookup = Promise.withResolvers<typeof target>();
        mocks.target.mockReturnValue(lookup.promise);
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        const opening = call("openTerminal", open());
        await vi.waitFor(() => expect(mocks.target).toHaveBeenCalled());
        mocks.freshSession.mockResolvedValue(null);
        recheckTerminals("organization-1");
        await vi.waitFor(() => expect(socket.disconnect).toHaveBeenCalledWith(true));
        lookup.resolve(target);
        await opening;
        expect(mocks.exec).not.toHaveBeenCalled();
    });

    it.each([null, {}, "bad", { terminalSessionKey: {} }])("ignores a malformed close payload %j", (payload) => {
        const { socket, call } = fakeSocket();
        new TerminalService().streamTerminal(socket as unknown as Socket);
        expect(() => call("closeTerminal", payload)).not.toThrow();
        call("disconnecting");
    });
});

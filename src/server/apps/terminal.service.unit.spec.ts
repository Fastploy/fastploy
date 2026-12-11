const mocks = vi.hoisted(() => ({
    freshSession: vi.fn(),
    appFindFirst: vi.fn(),
    ensureWriteApp: vi.fn(),
    target: vi.fn(),
    exec: vi.fn(),
}));
vi.mock("../auth/user-session.service", () => ({ default: { getFromHeaders: mocks.freshSession } }));
vi.mock("../adapters/db.client", () => ({ default: { client: { app: { findFirst: mocks.appFindFirst } } } }));
vi.mock("../utils/shared-authorization.utils", () => ({ ensureWriteApp: mocks.ensureWriteApp }));
vi.mock("../runtime/runtime-client", () => ({ default: { target: mocks.target, exec: mocks.exec } }));

import type { Socket } from "socket.io";
import type { AgentExecExit } from "@/shared/agent-protocol/v1/runtime";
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
        request: { headers: {} },
        data: { userSession: session },
        disconnect: vi.fn(),
        on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler)),
        off: vi.fn((event: string) => handlers.delete(event)),
        emit: vi.fn(),
    };
    return { socket, handlers, call: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args) };
}

const open = (terminalType: "sh" | "bash" = "sh") => ({
    replicaId: "r-web1",
    terminalType,
    terminalSessionKey: "session-1",
    columns: 120,
    rows: 40,
});

describe("TerminalService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.freshSession.mockResolvedValue({ userId: "user-1", organizationId: "organization-1" });
        mocks.target.mockResolvedValue(target);
        mocks.appFindFirst.mockResolvedValue({ id: "app-1" });
        mocks.ensureWriteApp.mockResolvedValue(undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
    });
    afterEach(() => vi.useRealTimers());

    it.each([
        ["sh", "/bin/sh"],
        ["bash", "/bin/bash"],
    ] as const)(
        "opens a %s on the Replica through the Agent's exec stream, with a TTY of the browser's size",
        async (type, shell) => {
            const { exec, print } = fakeExec();
            mocks.exec.mockResolvedValue(exec);
            const { socket, call } = fakeSocket();
            const acknowledge = vi.fn();
            new TerminalService().streamTerminal(socket as unknown as Socket);
            await call("openTerminal", open(type), acknowledge);

            expect(mocks.appFindFirst).toHaveBeenCalledWith({
                where: { id: "app-1", project: { organizationId: "organization-1" } },
                select: { id: true },
            });
            expect(mocks.exec).toHaveBeenCalledWith(target, {
                command: [shell],
                tty: true,
                stdin: true,
                columns: 120,
                rows: 40,
            });
            expect(acknowledge).toHaveBeenCalledWith({ status: "success" });
            print("$ ");
            expect(socket.emit).toHaveBeenCalledWith("session-1_output", "$ ");
        },
    );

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
                "\r\n[INFO] The shell exited with code 130 (SIGINT)\r\n",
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
                "\r\n[ERROR] The shell was killed: the container ran out of memory.\r\n",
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

import { act, cleanup, render, screen } from "@testing-library/react";

type Listener = (...args: unknown[]) => void;
type Acknowledge = (error: Error | null, result?: { status: "success" } | { status: "error"; message: string }) => void;

const mocks = vi.hoisted(() => ({
    listeners: new Map<string, Listener>(),
    acknowledge: undefined as Acknowledge | undefined,
    emit: vi.fn(),
    timeoutEmit: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    off: vi.fn(),
    write: vi.fn(),
    focus: vi.fn(),
    dispose: vi.fn(),
    inputDispose: vi.fn(),
    input: undefined as ((data: string) => void) | undefined,
    fit: vi.fn(),
    resized: undefined as (() => void) | undefined,
    disconnectObserver: vi.fn(),
}));
vi.mock("@xterm/xterm", () => ({
    Terminal: class {
        cols = 120;
        rows = 40;
        loadAddon() {}
        open() {}
        write = mocks.write;
        focus = mocks.focus;
        dispose = mocks.dispose;
        onData(listener: (data: string) => void) {
            mocks.input = listener;
            return { dispose: mocks.inputDispose };
        }
    },
}));
vi.mock("@xterm/addon-fit", () => ({
    FitAddon: class {
        fit = mocks.fit;
    },
}));
vi.mock("@/web/lib/sockets/sockets", () => ({
    serverTerminalSocket: {
        on: (event: string, listener: Listener) => mocks.listeners.set(event, listener),
        off: mocks.off,
        emit: mocks.emit,
        connect: mocks.connect,
        disconnect: mocks.disconnect,
        timeout: (ms: number) => ({
            emit: (event: string, payload: unknown, acknowledge: Acknowledge) => {
                mocks.timeoutEmit(ms, event, payload);
                mocks.acknowledge = acknowledge;
            },
        }),
    },
}));

import { terminalInputZodModel } from "@/shared/model/server-terminal.model";
import ServerTerminal from "./server-terminal";

const receive = (event: string, ...args: unknown[]) => act(() => mocks.listeners.get(event)?.(...args));

describe("ServerTerminal", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.listeners.clear();
        vi.stubGlobal(
            "ResizeObserver",
            class {
                constructor(callback: () => void) {
                    mocks.resized = callback;
                }
                observe() {}
                disconnect = mocks.disconnectObserver;
            },
        );
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("attaches to its session, relays typing and size, and shows what the Server sends", () => {
        render(<ServerTerminal sessionId="session-1" serverName="test-bed-1" />);
        expect(screen.getByText("Connecting")).toBeTruthy();
        expect(mocks.connect).toHaveBeenCalled();
        expect(mocks.timeoutEmit).toHaveBeenCalledWith(15_000, "attach", { sessionId: "session-1" });
        expect(mocks.write).toHaveBeenCalledWith(
            "Connecting to test-bed-1. The Server answers within a few seconds.\r\n",
        );

        act(() => mocks.acknowledge?.(null, { status: "success" }));
        receive("connected");
        expect(screen.getByText("Connected")).toBeTruthy();
        expect(mocks.emit).toHaveBeenCalledWith("resize", { cols: 120, rows: 40 });
        expect(mocks.focus).toHaveBeenCalled();

        mocks.input?.("ls\r");
        expect(mocks.emit).toHaveBeenCalledWith("input", "ls\r");
        mocks.emit.mockClear();
        const pasted = "☃🚀é\n".repeat(20_000);
        mocks.input?.(pasted);
        const inputs = mocks.emit.mock.calls.map(([, data]) => terminalInputZodModel.parse(data));
        expect(inputs.join("")).toBe(pasted);
        expect(Math.max(...inputs.map((input) => Buffer.byteLength(input)))).toBeLessThan(64 * 1024);
        expect(inputs.every((input) => input.isWellFormed())).toBe(true);
        mocks.resized?.();
        expect(mocks.fit).toHaveBeenCalled();

        receive("output", new Uint8Array([104, 105]).buffer);
        receive("output", "text");
        expect(mocks.write).toHaveBeenCalledWith(new Uint8Array([104, 105]));
        expect(mocks.write).toHaveBeenCalledWith("text");
    });

    it("says why the session ended and never reconnects", () => {
        render(<ServerTerminal sessionId="session-1" serverName="test-bed-1" />);
        receive("ended", "The session was idle for 15 minutes.");
        expect(screen.getByText("Ended")).toBeTruthy();
        expect(mocks.write).toHaveBeenLastCalledWith("\r\n\r\nThe session was idle for 15 minutes.\r\n");

        receive("disconnect");
        expect(mocks.write).toHaveBeenLastCalledWith("\r\n\r\nThe connection closed.\r\n");
        expect(mocks.connect).toHaveBeenCalledTimes(1);
    });

    it("ends when the session is refused or Fastploy does not answer", () => {
        render(<ServerTerminal sessionId="session-1" serverName="test-bed-1" />);
        act(() => mocks.acknowledge?.(null, { status: "error", message: "This terminal session is over." }));
        expect(mocks.write).toHaveBeenLastCalledWith("\r\n\r\nThis terminal session is over.\r\n");

        act(() => mocks.acknowledge?.(new Error("timeout")));
        expect(mocks.write).toHaveBeenLastCalledWith("\r\n\r\nFastploy did not answer. Open a new terminal.\r\n");
        expect(screen.getByText("Ended")).toBeTruthy();
    });

    it("lets go of the socket and the terminal when closed", () => {
        const { unmount } = render(<ServerTerminal sessionId="session-1" serverName="test-bed-1" />);
        unmount();
        expect(mocks.off.mock.calls.map(([event]) => event)).toEqual(["output", "connected", "ended", "disconnect"]);
        expect(mocks.disconnect).toHaveBeenCalled();
        expect(mocks.inputDispose).toHaveBeenCalled();
        expect(mocks.disconnectObserver).toHaveBeenCalled();
        expect(mocks.dispose).toHaveBeenCalled();
    });
});

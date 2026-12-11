import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
    resize: vi.fn(),
    resizeDispose: vi.fn(),
    terminalDispose: vi.fn(),
    inputDispose: vi.fn(),
    input: vi.fn<(data: string) => void>(),
    fit: vi.fn(),
    observe: vi.fn(),
    disconnectObserver: vi.fn(),
    write: vi.fn(),
    focus: vi.fn(),
    on: vi.fn<(event: string, listener: unknown) => void>(),
    once: vi.fn<(event: string, listener: () => void) => void>(),
    off: vi.fn(),
    emit: vi.fn(),
    connected: false,
    connect: vi.fn(),
    disconnect: vi.fn(),
}));
vi.mock("@xterm/xterm", () => ({
    Terminal: class {
        loadAddon() {}
        open() {}
        write = mocks.write;
        cols = 80;
        rows = 24;
        onData(listener: (data: string) => void) {
            mocks.input.mockImplementation(listener);
            return { dispose: mocks.inputDispose };
        }
        onResize(listener: (size: { cols: number; rows: number }) => void) {
            mocks.resize.mockImplementation(listener);
            return { dispose: mocks.resizeDispose };
        }
        dispose = mocks.terminalDispose;
        focus = mocks.focus;
    },
}));
vi.mock("@xterm/addon-fit", () => ({
    FitAddon: class {
        fit = mocks.fit;
    },
}));
vi.mock("@/web/lib/sockets/sockets", () => ({
    replicaTerminalSocket: {
        get connected() {
            return mocks.connected;
        },
        on: mocks.on,
        once: mocks.once,
        off: mocks.off,
        emit: mocks.emit,
        connect: mocks.connect,
        disconnect: mocks.disconnect,
        timeout: () => ({
            emit: (
                _event: string,
                _info: unknown,
                callback: (error: Error | null, result: { status: "success" }) => void,
            ) => callback(null, { status: "success" }),
        }),
    },
}));

import { terminalInputZodModel } from "@/shared/model/server-terminal.model";
import TerminalStreamed from "./terminal-streamed";

describe("TerminalStreamed resource cleanup", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.connected = false;
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe = mocks.observe;
                disconnect = mocks.disconnectObserver;
            },
        );
        vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
            callback(0);
            return 1;
        });
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("opens the chosen shell and disposes resources/listeners on disconnect", () => {
        render(<TerminalStreamed terminalInfo={{ replicaId: "pod-1" }} />);
        fireEvent.click(screen.getByRole("button", { name: "Open sh" }));
        expect(mocks.connect).toHaveBeenCalledTimes(1);
        expect(mocks.observe).toHaveBeenCalledTimes(1);
        const connectHandler = mocks.once.mock.calls.find(([event]) => event === "connect")?.[1];
        expect(connectHandler).toBeDefined();
        mocks.connected = true;
        act(() => connectHandler?.());
        expect(screen.getByText("sh connected")).toBeTruthy();
        expect(mocks.focus).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
        expect(mocks.terminalDispose).toHaveBeenCalledTimes(1);
        expect(mocks.inputDispose).toHaveBeenCalledTimes(1);
        expect(mocks.disconnectObserver).toHaveBeenCalledTimes(1);
        expect(mocks.off).toHaveBeenCalledTimes(5);
        expect(screen.getByText("Choose a shell")).toBeTruthy();
    });

    it("keeps output visible after a disconnect, drops input, and opens only an explicitly requested new session", () => {
        render(<TerminalStreamed terminalInfo={{ replicaId: "pod" }} />);
        fireEvent.click(screen.getByRole("button", { name: "Open sh" }));
        mocks.input("before-connect");
        expect(mocks.emit).not.toHaveBeenCalled();
        mocks.connected = true;
        act(() => mocks.once.mock.calls.find(([event]) => event === "connect")?.[1]());
        mocks.input("echo hello\n");
        expect(mocks.emit).toHaveBeenCalledWith(expect.stringContaining("_input"), "echo hello\n");
        const pasted = "INSERT INTO t VALUES (1);\r".repeat(10_000);
        mocks.emit.mockClear();
        mocks.input(pasted);
        const inputs = mocks.emit.mock.calls.map(([, data]) => terminalInputZodModel.parse(data));
        expect(inputs.join("")).toBe(pasted);
        const disconnect = mocks.on.mock.calls.find(([event]) => event === "disconnect")?.[1];
        if (typeof disconnect !== "function") throw new Error("Missing disconnect handler");
        mocks.connected = false;
        act(() => {
            disconnect();
        });
        act(() => {
            disconnect();
        });
        expect(mocks.write.mock.calls.filter(([text]) => text.includes("Session disconnected."))).toHaveLength(1);
        expect(screen.getByText("Session disconnected")).toBeTruthy();
        expect(mocks.terminalDispose).not.toHaveBeenCalled();
        const emissions = mocks.emit.mock.calls.length;
        mocks.input("do-not-replay\n");
        expect(mocks.emit).toHaveBeenCalledTimes(emissions);
        expect(mocks.connect).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole("button", { name: "New session" }));
        expect(mocks.connect).toHaveBeenCalledTimes(2);
        expect(mocks.terminalDispose).toHaveBeenCalledTimes(1);
    });

    it("disposes an active terminal when the component unmounts", () => {
        const { unmount } = render(<TerminalStreamed terminalInfo={{ replicaId: "pod-1" }} />);
        fireEvent.click(screen.getByRole("button", { name: "Open bash" }));
        unmount();
        expect(mocks.terminalDispose).toHaveBeenCalledTimes(1);
        expect(mocks.inputDispose).toHaveBeenCalledTimes(1);
        expect(mocks.disconnectObserver).toHaveBeenCalledTimes(1);
        expect(mocks.off).toHaveBeenCalledTimes(5);
    });
});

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
    opened: vi.fn<(info: unknown) => void>(),
    timedOut: false,
    answer: { status: "success" } as { status: "success" } | { status: "error"; message: string },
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
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-webgl", () => ({
    WebglAddon: class {
        constructor() {
            // As in a browser without WebGL: the terminal draws with the DOM.
            throw new Error("WebGL2 not supported");
        }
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
            emit: (_event: string, info: unknown, callback: (error: Error | null, result: unknown) => void) => {
                mocks.opened(info);
                if (mocks.timedOut) callback(new Error("operation has timed out"), undefined);
                else callback(null, mocks.answer);
            },
        }),
    },
}));

import { terminalInputZodModel } from "@/shared/model/terminal-setup-info.model";
import ShellSession from "./shell-session";

const handler = (event: string) => {
    const found = [...mocks.on.mock.calls, ...mocks.once.mock.calls].findLast(([name]) => name === event)?.[1];
    if (typeof found !== "function") throw new Error(`No ${event} handler`);
    return found as (...args: unknown[]) => void;
};
const connect = () => {
    mocks.connected = true;
    act(() => handler("connect")());
};

describe("ShellSession", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.connected = false;
        mocks.answer = { status: "success" };
        mocks.timedOut = false;
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe = mocks.observe;
                disconnect = mocks.disconnectObserver;
            },
        );
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("opens a shell at once in the Replica, at the terminal's size, without WebGL too", () => {
        render(<ShellSession replicaId="r-1" />);
        expect(screen.getByRole("status").textContent).toBe("Opening shell…");
        expect(mocks.connect).toHaveBeenCalledTimes(1);
        connect();
        expect(mocks.opened).toHaveBeenCalledWith(expect.objectContaining({ replicaId: "r-1", columns: 80, rows: 24 }));
        expect(screen.getByRole("status").textContent).toBe("Connected");
        expect(mocks.focus).toHaveBeenCalledTimes(1);
    });

    it("sends what is typed only while connected, a paste in parts the control plane takes, and the new size", () => {
        render(<ShellSession replicaId="r-1" />);
        mocks.input("before-connect");
        expect(mocks.emit).not.toHaveBeenCalled();
        connect();
        mocks.input("echo hello\r");
        expect(mocks.emit).toHaveBeenCalledWith(expect.stringMatching(/_input$/), "echo hello\r");
        const pasted = "INSERT INTO t VALUES (1);\r".repeat(10_000);
        mocks.emit.mockClear();
        mocks.input(pasted);
        expect(mocks.emit.mock.calls.map(([, data]) => terminalInputZodModel.parse(data)).join("")).toBe(pasted);
        mocks.resize({ cols: 100, rows: 30 });
        expect(mocks.emit).toHaveBeenLastCalledWith(expect.stringMatching(/_resize$/), { columns: 100, rows: 30 });
    });

    it("keeps the output when the shell ends, drops input, and opens a new shell on Enter or New shell", () => {
        render(<ShellSession replicaId="r-1" />);
        connect();
        const first = mocks.opened.mock.calls[0]?.[0] as { terminalSessionKey: string };
        act(() => handler("terminalClosed")("another-shell"));
        expect(screen.getByRole("status").textContent).toBe("Connected");
        act(() => handler("terminalClosed")(first.terminalSessionKey));
        expect(screen.getByRole("status").textContent).toBe("Shell ended");
        expect(mocks.terminalDispose).not.toHaveBeenCalled();
        const sent = mocks.emit.mock.calls.length;
        mocks.input("ls\r");
        expect(mocks.emit).toHaveBeenCalledTimes(sent);

        act(() => mocks.input("\r"));
        expect(mocks.opened).toHaveBeenCalledTimes(2);
        const second = mocks.opened.mock.calls[1]?.[0] as { terminalSessionKey: string };
        expect(second.terminalSessionKey).not.toBe(first.terminalSessionKey);
        expect(screen.getByRole("status").textContent).toBe("Connected");

        act(() => handler("disconnect")());
        expect(screen.getByRole("status").textContent).toBe("Not connected");
        expect(
            mocks.write.mock.calls.filter(([text]) => String(text).includes("connection to Fastploy dropped")),
        ).toHaveLength(1);
        fireEvent.click(screen.getByRole("button", { name: "New shell" }));
        expect(mocks.opened).toHaveBeenCalledTimes(3);
    });

    it("says why a shell didn't open", () => {
        mocks.answer = { status: "error", message: "This Replica is no longer running. Open the shell again." };
        render(<ShellSession replicaId="r-1" />);
        connect();
        expect(screen.getByRole("status").textContent).toBe("Not connected");
        expect(mocks.write).toHaveBeenCalledWith(expect.stringContaining("This Replica is no longer running."));
    });

    it("closes a shell that didn't answer in time, so one that starts late doesn't run unseen", () => {
        mocks.timedOut = true;
        render(<ShellSession replicaId="r-1" />);
        connect();
        expect(screen.getByRole("status").textContent).toBe("Not connected");
        expect(mocks.emit).toHaveBeenCalledWith("closeTerminal", expect.objectContaining({ replicaId: "r-1" }));
    });

    it("closes its shell, then the socket, and frees the terminal when it goes away", () => {
        const { unmount } = render(<ShellSession replicaId="r-1" />);
        connect();
        unmount();
        expect(mocks.emit).toHaveBeenCalledWith("closeTerminal", expect.objectContaining({ replicaId: "r-1" }));
        expect(mocks.disconnect).toHaveBeenCalledTimes(1);
        expect(mocks.terminalDispose).toHaveBeenCalledTimes(1);
        expect(mocks.inputDispose).toHaveBeenCalledTimes(1);
        expect(mocks.disconnectObserver).toHaveBeenCalledTimes(1);
        expect(mocks.off).toHaveBeenCalledTimes(5);
    });
});

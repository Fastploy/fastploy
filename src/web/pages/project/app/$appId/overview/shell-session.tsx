import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { terminalInputParts } from "@/shared/model/terminal-setup-info.model";
import "@xterm/xterm/css/xterm.css";
import { IconRefresh as Reconnect } from "@tabler/icons-react";
import { StreamUtils } from "@/shared/utils/stream.utils";
import { CONSOLE_SURFACE_STYLE } from "@/web/components/custom/console-surface";
import { consoleTerminalOptions, followTheme } from "@/web/components/custom/console-terminal";
import { Button } from "@/web/components/ui/button";
import { replicaTerminalSocket as socket } from "@/web/lib/sockets/sockets";
import { cn } from "@/web/lib/utils/utils";

type ShellStatus = "connecting" | "connected" | "ended" | "failed";
type OpenResult = { status: "success" } | { status: "error"; message: string };

/** How long the control plane may take to start the shell before the browser gives up on it. */
const OPEN_TIMEOUT_MS = 15_000;

const dim = (text: string) => `\r\n\x1b[2m${text}\x1b[0m\r\n`;
const red = (text: string) => `\r\n\x1b[31m${text}\x1b[0m\r\n`;

/**
 * The terminal the shell draws in: drawn by WebGL where the browser has it, fitted to its frame, its links clickable,
 * in the theme's colours. It lives as long as the dialog, so a reconnect keeps what the last session printed.
 */
function useShellTerminal() {
    const frame = useRef<HTMLDivElement>(null);
    const [terminal, setTerminal] = useState<Terminal>();

    useEffect(() => {
        const element = frame.current;
        if (!element) return;
        const term = new Terminal(consoleTerminalOptions());
        const unfollowTheme = followTheme(term);
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.loadAddon(new WebLinksAddon());
        term.open(element);
        // Without WebGL, as in a browser that turned it off, xterm draws with the DOM.
        try {
            const webgl = new WebglAddon();
            webgl.onContextLoss(() => webgl.dispose());
            term.loadAddon(webgl);
        } catch {}
        fit.fit();
        const observer = new ResizeObserver(() => fit.fit());
        observer.observe(element);
        setTerminal(term);
        return () => {
            observer.disconnect();
            unfollowTheme();
            term.dispose();
        };
    }, []);

    return { frame, terminal };
}

/**
 * One shell in the Replica: opened at once, typed into, resized with the frame, and ended by `exit`, the dialog
 * closing, or the connection dropping. Enter or New shell opens a new one in the same terminal.
 */
function useShellSession(terminal: Terminal | undefined, replicaId: string, attempt: number, reconnect: () => void) {
    const [status, setStatus] = useState<ShellStatus>("connecting");

    useEffect(() => {
        if (!terminal) return;
        const info = { replicaId, terminalSessionKey: `${replicaId}-${attempt}-${crypto.randomUUID()}` };
        const events = {
            input: StreamUtils.getInputStreamName(info),
            output: StreamUtils.getOutputStreamName(info),
            resize: StreamUtils.getResizeStreamName(info),
        };
        let live = false;
        let over = false;
        const end = (next: "ended" | "failed", message?: string) => {
            if (over) return;
            over = true;
            live = false;
            if (message) terminal.write(red(message));
            terminal.write(dim("Press Enter to open a new shell."));
            setStatus(next);
        };
        const open = () => {
            const size = { columns: terminal.cols, rows: terminal.rows };
            socket
                .timeout(OPEN_TIMEOUT_MS)
                .emit("openTerminal", { ...info, ...size }, (error: Error | null, result?: OpenResult) => {
                    if (over) return;
                    if (error) {
                        // A shell that starts after all must not run on unseen.
                        socket.emit("closeTerminal", info);
                        return end("failed", "The shell didn't answer in time.");
                    }
                    if (result?.status !== "success")
                        return end("failed", result?.message ?? "The shell couldn't start.");
                    live = true;
                    setStatus("connected");
                    // The frame may have changed size while the shell started.
                    if (terminal.cols !== size.columns || terminal.rows !== size.rows)
                        socket.emit(events.resize, { columns: terminal.cols, rows: terminal.rows });
                    terminal.focus();
                });
        };
        const onOutput = (data: string) => terminal.write(data);
        const onClosed = (key: string) => key === info.terminalSessionKey && end("ended");
        const onDisconnect = () => end("failed", "The connection to Fastploy dropped.");
        const onConnectError = () => end("failed", "Couldn't reach Fastploy. Check your connection.");
        const input = terminal.onData((data) => {
            if (live) for (const part of terminalInputParts(data)) socket.emit(events.input, part);
            else if (over && data === "\r") reconnect();
        });
        const resize = terminal.onResize(({ cols, rows }) => {
            if (live) socket.emit(events.resize, { columns: cols, rows });
        });
        socket.on(events.output, onOutput);
        socket.on("terminalClosed", onClosed);
        socket.on("disconnect", onDisconnect);
        socket.on("connect_error", onConnectError);
        setStatus("connecting");
        if (socket.connected) open();
        else {
            socket.once("connect", open);
            socket.connect();
        }
        return () => {
            if (!over && socket.connected) socket.emit("closeTerminal", info);
            over = true;
            socket.off(events.output, onOutput);
            socket.off("terminalClosed", onClosed);
            socket.off("disconnect", onDisconnect);
            socket.off("connect_error", onConnectError);
            socket.off("connect", open);
            input.dispose();
            resize.dispose();
        };
    }, [terminal, replicaId, attempt, reconnect]);

    return status;
}

const STATUS: Record<ShellStatus, { label: string; dot: string }> = {
    connecting: { label: "Opening shell…", dot: "animate-pulse bg-warning" },
    connected: { label: "Connected", dot: "bg-success" },
    ended: { label: "Shell ended", dot: "bg-muted-foreground" },
    failed: { label: "Not connected", dot: "bg-danger" },
};

/**
 * A shell in one Replica, for as long as the dialog shows it, under a bar with `lead` (the Replica picker) and the
 * shell's state. The socket closes with it.
 */
export default function ShellSession({ replicaId, lead }: { replicaId: string; lead?: ReactNode }) {
    const { frame, terminal } = useShellTerminal();
    const [attempt, setAttempt] = useState(0);
    const reconnect = useCallback(() => setAttempt((count) => count + 1), []);
    const status = useShellSession(terminal, replicaId, attempt, reconnect);
    // Declared last, so it runs after the session's own cleanup has asked for its shell to close.
    useEffect(() => () => void socket.disconnect(), []);
    const over = status === "ended" || status === "failed";

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex min-h-8 flex-wrap items-center gap-3">
                {lead}
                <span role="status" className="ml-auto flex items-center gap-2 text-copy-13 text-muted-foreground">
                    <span className={cn("size-2 rounded-full", STATUS[status].dot)} />
                    {STATUS[status].label}
                </span>
                {over && (
                    <Button variant="secondary" size="sm" onClick={reconnect}>
                        <Reconnect /> New shell
                    </Button>
                )}
            </div>
            <div
                className="console-surface flex min-h-[360px] flex-1 overflow-hidden rounded-lg p-3 md:min-h-[440px]"
                style={CONSOLE_SURFACE_STYLE}
            >
                <div ref={frame} data-shell className="h-full min-h-0 w-full" />
            </div>
        </div>
    );
}

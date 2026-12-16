import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import { terminalInputParts } from "@/shared/model/server-terminal.model";
import type { TerminalSetupInfoModel } from "@/shared/model/terminal-setup-info.model";
import "@xterm/xterm/css/xterm.css";
import { StreamUtils } from "@/shared/utils/stream.utils";
import { CONSOLE_SURFACE_STYLE } from "@/web/components/custom/console-surface";
import { consoleTerminalOptions, followTheme } from "@/web/components/custom/console-terminal";
import { Button } from "@/web/components/ui/button";
import { replicaTerminalSocket } from "@/web/lib/sockets/sockets";
import { cn } from "@/web/lib/utils/utils";

type TerminalStatus = "idle" | "connecting" | "connected" | "disconnected" | "error";
type TerminalOpenResult = { status: "success" } | { status: "error"; message: string };

export default function TerminalStreamed({ terminalInfo }: { terminalInfo: TerminalSetupInfoModel }) {
    const terminalWindow = useRef<HTMLDivElement>(null);
    const terminalResources = useRef<{
        terminal?: Terminal;
        fitAddon?: FitAddon;
        resizeObserver?: ResizeObserver;
        input?: { dispose: () => void };
        resize?: { dispose: () => void };
        unfollowTheme?: () => void;
    }>({});
    const connection = useRef<{
        output?: { event: string; listener: (data: string) => void };
        error?: (error: Error) => void;
        connect?: () => void;
        disconnect?: () => void;
        end?: (sessionKey: string) => void;
        ready?: boolean;
        info?: TerminalSetupInfoModel;
    }>({});
    const [sessionTerminalInfo, setSessionTerminalInfo] = useState<
        TerminalSetupInfoModel & { terminalType: "sh" | "bash" }
    >();
    const [status, setStatus] = useState<TerminalStatus>("idle");

    const disconnectTerminalSession = useCallback(() => {
        const activeSession = connection.current.info;
        if (activeSession && replicaTerminalSocket.connected)
            replicaTerminalSocket.emit("closeTerminal", activeSession);
        if (connection.current.output)
            replicaTerminalSocket.off(connection.current.output.event, connection.current.output.listener);
        if (connection.current.error) replicaTerminalSocket.off("connect_error", connection.current.error);
        if (connection.current.connect) replicaTerminalSocket.off("connect", connection.current.connect);
        if (connection.current.disconnect) replicaTerminalSocket.off("disconnect", connection.current.disconnect);
        if (connection.current.end) replicaTerminalSocket.off("terminalClosed", connection.current.end);
        connection.current.output = undefined;
        connection.current.error = undefined;
        connection.current.connect = undefined;
        connection.current.disconnect = undefined;
        connection.current.end = undefined;
        connection.current.ready = false;
        terminalResources.current.input?.dispose();
        terminalResources.current.input = undefined;
        terminalResources.current.resize?.dispose();
        terminalResources.current.resize = undefined;
        terminalResources.current.unfollowTheme?.();
        terminalResources.current.unfollowTheme = undefined;
        terminalResources.current.terminal?.dispose();
        terminalResources.current.terminal = undefined;
        terminalResources.current.fitAddon = undefined;
        terminalResources.current.resizeObserver?.disconnect();
        terminalResources.current.resizeObserver = undefined;
        connection.current.info = undefined;
        setSessionTerminalInfo(undefined);
        setStatus("idle");
        replicaTerminalSocket.disconnect();
    }, []);

    useEffect(() => disconnectTerminalSession, [disconnectTerminalSession]);

    const startTerminalSession = (terminalType: "sh" | "bash") => {
        if (!terminalWindow.current) return;
        const terminalSessionKey = `${terminalInfo.replicaId}-${terminalType}-${Date.now()}`;
        const sized = { ...terminalInfo, terminalSessionKey, terminalType };
        const terminalInputKey = StreamUtils.getInputStreamName(sized);
        const terminalOutputKey = StreamUtils.getOutputStreamName(sized);
        const term = new Terminal({ ...consoleTerminalOptions(), convertEol: true });
        terminalResources.current.unfollowTheme = followTheme(term);
        const fitAddon = new FitAddon();
        term.loadAddon(fitAddon);
        term.open(terminalWindow.current);
        terminalResources.current.fitAddon = fitAddon;
        terminalResources.current.resizeObserver = new ResizeObserver(() => fitAddon.fit());
        terminalResources.current.resizeObserver.observe(terminalWindow.current);
        fitAddon.fit();
        const termInfo = { ...sized, columns: term.cols, rows: term.rows } satisfies TerminalSetupInfoModel;
        const terminalResizeKey = StreamUtils.getResizeStreamName(termInfo);
        terminalResources.current.resize = term.onResize(({ cols, rows }) => {
            if (replicaTerminalSocket.connected && connection.current.ready)
                replicaTerminalSocket.emit(terminalResizeKey, { columns: cols, rows });
        });
        term.write(`Connecting to ${terminalType}...\r\n`);
        terminalResources.current.input = term.onData((data) => {
            if (!replicaTerminalSocket.connected || !connection.current.ready) return;
            for (const part of terminalInputParts(data)) replicaTerminalSocket.emit(terminalInputKey, part);
        });

        const handleOutput = (data: string) => term.write(data);
        connection.current.output = { event: terminalOutputKey, listener: handleOutput };
        // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- kept in connection.current and removed by disconnectTerminalSession, which the unmount effect runs
        replicaTerminalSocket.on(terminalOutputKey, handleOutput);

        const fail = (message: string) => {
            if (connection.current.info !== termInfo) return;
            connection.current.ready = false;
            setStatus("error");
            term.write(`\r\n[ERROR] ${message}\r\n`);
        };
        const openTerminal = () => {
            replicaTerminalSocket
                .timeout(15_000)
                .emit("openTerminal", termInfo, (error: Error | null, result?: TerminalOpenResult) => {
                    if (connection.current.info !== termInfo || !replicaTerminalSocket.connected) return;
                    if (error) return fail("The terminal didn't answer in time. Open a new session.");
                    if (!result || result.status === "error")
                        return fail(result?.message ?? "The terminal couldn't start. Open a new session.");
                    connection.current.ready = true;
                    setStatus("connected");
                    term.focus();
                });
        };
        connection.current.connect = openTerminal;
        connection.current.error = (error) =>
            fail(error.message || "Couldn't reach the terminal. Check your connection, then open a new session.");
        connection.current.disconnect = () => {
            if (connection.current.info !== termInfo) return;
            connection.current.info = undefined;
            connection.current.ready = false;
            terminalResources.current.input?.dispose();
            terminalResources.current.input = undefined;
            setStatus("disconnected");
            term.write("\r\nSession disconnected. Open a new session to continue.\r\n");
        };
        connection.current.end = (sessionKey) => {
            if (sessionKey === termInfo.terminalSessionKey) connection.current.disconnect?.();
        };
        replicaTerminalSocket.once("connect", openTerminal);
        replicaTerminalSocket.on("connect_error", connection.current.error);
        replicaTerminalSocket.on("disconnect", connection.current.disconnect);
        replicaTerminalSocket.on("terminalClosed", connection.current.end);
        connection.current.info = termInfo;
        setStatus("connecting");
        if (replicaTerminalSocket.connected) openTerminal();
        else replicaTerminalSocket.connect();

        terminalResources.current.terminal = term;
        setSessionTerminalInfo(termInfo);
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                {!sessionTerminalInfo ? (
                    <div className="flex gap-2">
                        <Button variant="secondary" onClick={() => startTerminalSession("sh")}>
                            Open sh
                        </Button>
                        <Button variant="secondary" onClick={() => startTerminalSession("bash")}>
                            Open bash
                        </Button>
                    </div>
                ) : status === "disconnected" || status === "error" ? (
                    <Button
                        variant="secondary"
                        onClick={() => {
                            const shell = sessionTerminalInfo.terminalType;
                            disconnectTerminalSession();
                            startTerminalSession(shell);
                        }}
                    >
                        New session
                    </Button>
                ) : (
                    <Button variant="outline" onClick={disconnectTerminalSession}>
                        Disconnect
                    </Button>
                )}
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className={cn("size-2 rounded-full", statusStyles[status])} />
                    {status === "connected" ? `${sessionTerminalInfo?.terminalType} connected` : statusLabels[status]}
                </div>
            </div>
            <div
                className={cn(
                    "console-surface relative min-h-[360px] flex-1 overflow-hidden rounded-lg p-3 md:min-h-[440px]",
                    !sessionTerminalInfo && "grid place-items-center",
                )}
                style={CONSOLE_SURFACE_STYLE}
            >
                {!sessionTerminalInfo && <p className="text-sm text-muted-foreground">Open a shell to start.</p>}
                <div
                    ref={terminalWindow}
                    className={cn("h-full min-h-0 w-full", !sessionTerminalInfo && "absolute inset-0 invisible")}
                />
            </div>
        </div>
    );
}

const statusStyles: Record<TerminalStatus, string> = {
    connected: "bg-success",
    error: "bg-danger",
    disconnected: "bg-warning",
    connecting: "animate-pulse bg-warning",
    idle: "bg-muted-foreground",
};
const statusLabels: Record<Exclude<TerminalStatus, "connected">, string> = {
    connecting: "Connecting…",
    error: "Connection failed",
    disconnected: "Session disconnected",
    idle: "Choose a shell",
};

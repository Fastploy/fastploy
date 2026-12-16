import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import { terminalInputParts } from "@/shared/model/server-terminal.model";
import { CONSOLE_SURFACE_STYLE } from "@/web/components/custom/console-surface";
import { consoleTerminalOptions, followTheme } from "@/web/components/custom/console-terminal";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { serverTerminalSocket } from "@/web/lib/sockets/sockets";

type Status = "connecting" | "connected" | "ended";
type AttachResult = { status: "success" } | { status: "error"; message: string };

const statusBadges: Record<Status, { label: string; tone: "neutral" | "success" }> = {
    connecting: { label: "Connecting", tone: "neutral" },
    connected: { label: "Connected", tone: "success" },
    ended: { label: "Ended", tone: "neutral" },
};

/**
 * A live terminal to a Server's host. It attaches to a session opened with a two-factor code, and never
 * reconnects: an ended session needs a new one.
 */
export default function ServerTerminal({ sessionId, serverName }: { sessionId: string; serverName: string }) {
    const container = useRef<HTMLDivElement>(null);
    const [status, setStatus] = useState<Status>("connecting");

    useEffect(() => {
        if (!container.current) return;
        const terminal = new Terminal(consoleTerminalOptions());
        const unfollow = followTheme(terminal);
        const fit = new FitAddon();
        terminal.loadAddon(fit);
        terminal.open(container.current);
        fit.fit();
        terminal.write(`Connecting to ${serverName}. The Server answers within a few seconds.\r\n`);

        const sendSize = () => serverTerminalSocket.emit("resize", { cols: terminal.cols, rows: terminal.rows });
        const resizeObserver = new ResizeObserver(() => {
            fit.fit();
            sendSize();
        });
        resizeObserver.observe(container.current);
        const input = terminal.onData((data) => {
            for (const part of terminalInputParts(data)) serverTerminalSocket.emit("input", part);
        });

        const onOutput = (data: ArrayBuffer | Uint8Array | string) =>
            terminal.write(typeof data === "string" ? data : new Uint8Array(data));
        const onConnected = () => {
            setStatus("connected");
            sendSize();
            terminal.focus();
        };
        const end = (reason: string) => {
            setStatus("ended");
            terminal.write(`\r\n\r\n${reason}\r\n`);
        };
        const onEnded = (reason: string) => end(reason);
        const onDisconnect = () => end("The connection closed.");
        serverTerminalSocket.on("output", onOutput);
        serverTerminalSocket.on("connected", onConnected);
        serverTerminalSocket.on("ended", onEnded);
        serverTerminalSocket.on("disconnect", onDisconnect);
        serverTerminalSocket.connect();
        serverTerminalSocket
            .timeout(15_000)
            .emit("attach", { sessionId }, (error: Error | null, result?: AttachResult) => {
                if (error) return end("Fastploy did not answer. Open a new terminal.");
                if (result?.status === "error") end(result.message);
            });

        return () => {
            serverTerminalSocket.off("output", onOutput);
            serverTerminalSocket.off("connected", onConnected);
            serverTerminalSocket.off("ended", onEnded);
            serverTerminalSocket.off("disconnect", onDisconnect);
            serverTerminalSocket.disconnect();
            input.dispose();
            resizeObserver.disconnect();
            unfollow();
            terminal.dispose();
        };
    }, [sessionId, serverName]);

    return (
        <div className="flex h-full min-h-0 flex-col gap-3">
            <div className="flex items-center gap-2 text-copy-13 text-muted-foreground">
                <span className="font-mono text-foreground">{serverName}</span>
                <StatusBadge tone={statusBadges[status].tone} busy={status === "connecting"}>
                    {statusBadges[status].label}
                </StatusBadge>
                <span className="ml-auto">Recorded. Ends after 15 idle minutes.</span>
            </div>
            <div
                ref={container}
                data-testid="server-terminal"
                className="min-h-0 flex-1 overflow-hidden rounded-lg p-2"
                style={CONSOLE_SURFACE_STYLE}
            />
        </div>
    );
}

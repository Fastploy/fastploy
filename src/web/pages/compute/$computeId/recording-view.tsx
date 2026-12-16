import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";
import "@xterm/xterm/css/xterm.css";
import { CONSOLE_SURFACE_STYLE } from "@/web/components/custom/console-surface";
import { consoleTerminalOptions, followTheme } from "@/web/components/custom/console-terminal";
import { recordingOutput } from "./compute-detail.utils";

/** Replays a recording's output all at once, as the terminal looked at the end. */
export default function RecordingView({ recording }: { recording: string }) {
    const container = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!container.current) return;
        const terminal = new Terminal({ ...consoleTerminalOptions(), cursorBlink: false, disableStdin: true });
        const fit = new FitAddon();
        terminal.loadAddon(fit);
        terminal.open(container.current);
        fit.fit();
        for (const text of recordingOutput(recording)) terminal.write(text);
        const unfollow = followTheme(terminal);
        return () => {
            unfollow();
            terminal.dispose();
        };
    }, [recording]);
    return <div ref={container} className="h-full overflow-hidden rounded-lg p-2" style={CONSOLE_SURFACE_STYLE} />;
}

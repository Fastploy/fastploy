import type { ITerminalOptions } from "@xterm/xterm";

/**
 * How every terminal in Fastploy looks. xterm.js draws and measures on a canvas, which cannot read CSS custom
 * properties: the colours are kept in sync with --console and --brand by hand, and the mono font is read from
 * --font-mono when a terminal is made. Given `var(--font-mono)` itself, xterm measures its cells in the canvas
 * default font and spaces every letter apart.
 */
export function consoleTerminalOptions(): ITerminalOptions {
    return {
        cursorBlink: true,
        fontSize: 13,
        fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace",
        theme: { background: "#050506", foreground: "#f4f4f5", cursor: "#f45120" },
    };
}

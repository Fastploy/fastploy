import type { ITerminalOptions } from "@xterm/xterm";

/**
 * How every terminal in Fastploy looks. xterm.js draws and measures on a canvas, which cannot read CSS custom
 * properties, so the design's tokens are read when a terminal is made: the frame behind it, ink for the text and the
 * cursor (orange is for deploying only), and the mono font. Given `var(--font-mono)` itself, xterm measures its
 * cells in the canvas default font and spaces every letter apart.
 */
export function consoleTerminalOptions(): ITerminalOptions {
    const tokens = getComputedStyle(document.documentElement);
    const token = (name: string) => tokens.getPropertyValue(name).trim();
    return {
        cursorBlink: true,
        fontSize: 13,
        fontFamily: token("--font-mono") || "monospace",
        theme: { background: token("--frame"), foreground: token("--ink"), cursor: token("--ink") },
    };
}

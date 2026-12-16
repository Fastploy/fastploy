import type { ITerminalOptions, ITheme, Terminal } from "@xterm/xterm";

const tokenReader = () => {
    const tokens = getComputedStyle(document.documentElement);
    return (name: string) => tokens.getPropertyValue(name).trim();
};

/** The frame behind the text, ink for the text and the cursor (orange is for deploying only). */
function consoleTheme(): ITheme {
    const token = tokenReader();
    return { background: token("--frame"), foreground: token("--ink"), cursor: token("--ink") };
}

/**
 * How every terminal in Fastploy looks. xterm.js draws and measures on a canvas, which cannot read CSS custom
 * properties, so the design's tokens are read when a terminal is made, and again by `followTheme` when the theme
 * changes. Given `var(--font-mono)` itself, xterm measures its cells in the canvas default font and spaces every
 * letter apart. ANSI colours made for a dark screen are lifted to 4.5:1 against whichever frame is behind them.
 */
export function consoleTerminalOptions(): ITerminalOptions {
    return {
        cursorBlink: true,
        fontSize: 13,
        fontFamily: tokenReader()("--font-mono") || "monospace",
        minimumContrastRatio: 4.5,
        theme: consoleTheme(),
    };
}

const following = new Set<Terminal>();
let themeObserver: MutationObserver | undefined;

/** Repaints a terminal in the new theme's colours when the person switches theme; returns the call that stops it. */
export function followTheme(terminal: Terminal) {
    following.add(terminal);
    themeObserver ??= new MutationObserver(() => {
        const theme = consoleTheme();
        for (const each of following) each.options.theme = theme;
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
        following.delete(terminal);
    };
}

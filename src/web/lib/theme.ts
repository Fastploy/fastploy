import { rememberPref } from "@/web/lib/utils/browser-prefs.utils";

/**
 * The dashboard's two palettes (globals.css, Layer 1): dark, the default, and light. This browser keeps the choice
 * in the `fp-theme` cookie, which index.html reads before the first paint so a light page never flashes dark.
 */
type Theme = "dark" | "light";

const THEME_COOKIE = "fp-theme";

// Read from the page, not the cookie: another tab may have changed the cookie, and a browser that blocks cookies
// still has to switch back.
const currentTheme = (): Theme => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

/** Switches to the other palette and remembers it: `data-theme` picks the tokens, `dark` keeps the `dark:` variant. */
export function toggleTheme() {
    const theme: Theme = currentTheme() === "dark" ? "light" : "dark";
    rememberPref(THEME_COOKIE, theme);
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "dark");
}

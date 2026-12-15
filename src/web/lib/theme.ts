import { documentCookies, rememberPref } from "@/web/lib/utils/browser-prefs.utils";

/**
 * The dashboard's two palettes (globals.css, Layer 1): dark, the default, and light. This browser keeps the choice
 * in the `fp-theme` cookie, which index.html reads before the first paint so a light page never flashes dark.
 */
type Theme = "dark" | "light";

const THEME_COOKIE = "fp-theme";

const currentTheme = (): Theme => (documentCookies().get(THEME_COOKIE)?.value === "light" ? "light" : "dark");

/** Switches to the other palette and remembers it: `data-theme` picks the tokens, `dark` keeps the `dark:` variant. */
export function toggleTheme() {
    const theme: Theme = currentTheme() === "dark" ? "light" : "dark";
    rememberPref(THEME_COOKIE, theme);
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "dark");
}

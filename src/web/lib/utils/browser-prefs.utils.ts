import { isTimeZone } from "@/shared/format/date";

// Preferences this browser keeps: the sidebar as it was left, the time zone times show in, whether letter
// shortcuts work, and how the Projects lay out. Kept in cookies,
// not localStorage, so the server renders the first paint the same way.

type RequestCookies = { get(name: string): { value: string } | undefined };

export interface SidebarPrefs {
    /** 0 when unset; the frame clamps it and falls back to its default. */
    width: number;
    collapsed: boolean;
}

export const SIDEBAR_WIDTH_COOKIE = "fp-sidebar-width";
export const SIDEBAR_COLLAPSED_COOKIE = "fp-sidebar-collapsed";

/** Reads the prefs from the request's cookies. */
export function readSidebarPrefs(cookies: RequestCookies): SidebarPrefs {
    return {
        width: Number(cookies.get(SIDEBAR_WIDTH_COOKIE)?.value) || 0,
        collapsed: cookies.get(SIDEBAR_COLLAPSED_COOKIE)?.value === "1",
    };
}

export type TimeZoneChoice = "local" | "utc";

export interface TimeZonePrefs {
    /** Times show in the browser's own zone unless the person picked UTC. */
    choice: TimeZoneChoice;
    /** The browser's zone, such as "Europe/Paris", once it has told the server; undefined before. */
    localZone: string | undefined;
}

export const LOCAL_ZONE_COOKIE = "fp-local-zone";
export const TIME_ZONE_CHOICE_COOKIE = "fp-time-zone";

export function readTimeZonePrefs(cookies: RequestCookies): TimeZonePrefs {
    const localZone = cookies.get(LOCAL_ZONE_COOKIE)?.value;
    return {
        choice: cookies.get(TIME_ZONE_CHOICE_COOKIE)?.value === "utc" ? "utc" : "local",
        localZone: localZone && isTimeZone(localZone) ? localZone : undefined,
    };
}

/** The zone times show in: UTC when picked, or while the browser's own zone is not known yet. */
export function displayTimeZone({ choice, localZone }: TimeZonePrefs) {
    return choice === "utc" || !localZone ? "UTC" : localZone;
}

/** Whether `G` then a letter opens pages; on unless the person turned letter shortcuts off (WCAG 2.1.4). */
export const LETTER_SHORTCUTS_COOKIE = "fp-letter-shortcuts";

export function readLetterShortcuts(cookies: RequestCookies): boolean {
    return cookies.get(LETTER_SHORTCUTS_COOKIE)?.value !== "off";
}

/** This page's cookies, read the way the server reads a request's. */
export function documentCookies(): RequestCookies {
    const values = new Map(
        document.cookie.split("; ").map((pair) => {
            const [name, ...value] = pair.split("=");
            return [name, decodeURIComponent(value.join("="))] as const;
        }),
    );
    return { get: (name) => (values.has(name) ? { value: values.get(name) ?? "" } : undefined) };
}

/** A year, how long a preference is kept unless it says otherwise. */
const PREF_MAX_AGE = 31536000;

export function rememberPref(name: string, value: string, maxAge = PREF_MAX_AGE) {
    // biome-ignore lint/suspicious/noDocumentCookie: one first-party preference; the Cookie Store API is not in every browser.
    document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAge}; samesite=lax`;
}

/** The Projects page as cards or as a list, as the person last left it. */
export type ProjectsView = "cards" | "list";

export const PROJECTS_VIEW_COOKIE = "fp-projects-view";

export function readProjectsView(cookies: RequestCookies): ProjectsView {
    return cookies.get(PROJECTS_VIEW_COOKIE)?.value === "list" ? "list" : "cards";
}

import { useSyncExternalStore } from "react";
import {
    documentCookies,
    LETTER_SHORTCUTS_COOKIE,
    readLetterShortcuts,
    rememberPref,
} from "@/web/lib/utils/browser-prefs.utils";

const listeners = new Set<() => void>();

/** Whether `G` then a letter opens pages in this browser, as the person last chose under Account. */
export function letterShortcutsOn(): boolean {
    return readLetterShortcuts(documentCookies());
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

/**
 * The letter-shortcuts setting and a way to change it. This browser remembers it, as it does the time zone; the
 * server's first paint shows them on, the default.
 */
export function useLetterShortcuts() {
    const on = useSyncExternalStore(subscribe, letterShortcutsOn, () => true);
    const setOn = (value: boolean) => {
        rememberPref(LETTER_SHORTCUTS_COOKIE, value ? "on" : "off");
        for (const listener of listeners) listener();
    };
    return [on, setOn] as const;
}

import { useCallback, useSyncExternalStore } from "react";

const PREFIX = "fp-dismissed:";
const CHANGED = "fp-dismissed";

function read(key: string) {
    try {
        return localStorage.getItem(PREFIX + key) !== null;
    } catch {
        return false;
    }
}

function subscribe(onChange: () => void) {
    // Another tab dismissing it fires `storage`; this one fires its own event, as `storage` skips the tab that wrote.
    window.addEventListener("storage", onChange);
    window.addEventListener(CHANGED, onChange);
    return () => {
        window.removeEventListener("storage", onChange);
        window.removeEventListener(CHANGED, onChange);
    };
}

/**
 * Whether the person dismissed the notice `key` names in this browser, and the way to. A key names one occurrence,
 * such as one restore, so the next one shows again. Without storage, as in a private window that refuses it, the
 * notice still hides until the page reloads.
 */
export function useDismissed(key: string) {
    const dismissed = useSyncExternalStore(
        subscribe,
        () => read(key),
        () => false,
    );
    const dismiss = useCallback(() => {
        try {
            localStorage.setItem(PREFIX + key, new Date().toISOString());
        } catch {
            hidden.add(key);
        }
        window.dispatchEvent(new Event(CHANGED));
    }, [key]);
    return [dismissed || hidden.has(key), dismiss] as const;
}

/** The notices dismissed in a browser that keeps nothing, for as long as the page is open. */
const hidden = new Set<string>();

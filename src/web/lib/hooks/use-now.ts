import { useSyncExternalStore } from "react";

/** How often relative times ("12m", "3 minutes ago") read the clock again. */
const TICK_MS = 30_000;

const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(listener: () => void) {
    listeners.add(listener);
    timer ??= setInterval(() => {
        now = Date.now();
        for (const notify of listeners) notify();
    }, TICK_MS);
    return () => {
        listeners.delete(listener);
        if (listeners.size > 0 || !timer) return;
        clearInterval(timer);
        timer = undefined;
    };
}

const read = () => now;

/**
 * The time, read again every 30 seconds by one clock every subscriber shares, so a relative time on screen keeps
 * telling the truth without a refetch.
 */
export function useNow() {
    return useSyncExternalStore(subscribe, read, read);
}

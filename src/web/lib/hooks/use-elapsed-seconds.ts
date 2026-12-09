import { useEffect, useState } from "react";

/** Seconds since `startedAt`, ticking once a second while `running`. */
export function useElapsedSeconds(startedAt: string | Date | undefined, running = true) {
    const startMs = startedAt ? new Date(startedAt).getTime() : undefined;
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!running || startMs === undefined) return;
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [running, startMs]);
    if (startMs === undefined || Number.isNaN(startMs)) return undefined;
    return Math.max(0, Math.floor((Math.max(now, startMs) - startMs) / 1000));
}

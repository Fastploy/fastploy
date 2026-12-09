import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { CatchUtils } from "@/shared/utils/catch.utils";

/**
 * Calls back every interval, never while a call is still running. A hidden tab skips its turns and
 * polls again as soon as it is shown.
 */
export function useSerializedPolling(
    callback: () => Promise<unknown>,
    intervalMs: number,
    immediate = false,
    enabled = true,
) {
    // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- the returned cleanup clears the pending timer and sets `cancelled`, which stops a running poll from scheduling another
    useEffect(() => {
        if (!enabled) return;
        let cancelled = false;
        let running = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const poll = async () => {
            timer = undefined;
            if (document.hidden) return;
            running = true;
            try {
                await callback();
            } catch (error) {
                if (!cancelled) console.warn("Background refresh failed; retrying.", error);
            } finally {
                running = false;
                if (!cancelled) timer = setTimeout(startPoll, intervalMs);
            }
        };
        // poll catches its callback's failures, so nothing waits for it.
        const startPoll = () => CatchUtils.detach(poll(), "Background refresh");
        const onVisibilityChange = () => {
            if (document.hidden || running) return;
            clearTimeout(timer);
            startPoll();
        };

        document.addEventListener("visibilitychange", onVisibilityChange);
        if (immediate) startPoll();
        else timer = setTimeout(startPoll, intervalMs);

        return () => {
            cancelled = true;
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, [callback, enabled, immediate, intervalMs]);
}

/** Refetches the page's data every interval while `enabled`, such as while something is settling. */
export function useRefreshWhile(enabled: boolean, intervalMs: number) {
    const queryClient = useQueryClient();
    const refresh = useCallback(async () => queryClient.invalidateQueries(), [queryClient]);
    useSerializedPolling(refresh, intervalMs, false, enabled);
}

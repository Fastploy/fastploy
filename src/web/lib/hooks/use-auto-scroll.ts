import { type RefObject, useEffect, useState } from "react";

/** How close to the end counts as reading the newest line, so a fraction of a row left over still follows. */
const FOLLOW_SLACK_PX = 24;

/**
 * Keeps a log pinned to its newest line until the reader scrolls up, and again once they scroll back down. It follows
 * each change of `newest`; while `newest` is undefined it stays where it is. The scroll element calls the returned
 * handler on `scroll`.
 */
export function useAutoScroll(ref: RefObject<HTMLElement | null>, newest: unknown) {
    const [following, setFollowing] = useState(true);
    useEffect(() => {
        if (following && newest !== undefined && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
    }, [following, newest, ref]);
    return () => {
        const element = ref.current;
        if (!element) return;
        setFollowing(element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_SLACK_PX);
    };
}

import { useEffect, useRef, useState } from "react";

/** Keeps the log pinned to its newest line until the reader scrolls up, and again once they scroll back down. */
export function useAutoScroll(lastLineId: string | undefined) {
    const [autoScroll, setAutoScroll] = useState(true);
    const ref = useRef<HTMLDivElement>(null);
    // Keyed on the newest line, not the count: a full buffer keeps its length as lines arrive.
    useEffect(() => {
        if (autoScroll && lastLineId !== undefined && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
    }, [autoScroll, lastLineId]);
    const onScroll = () => {
        const element = ref.current;
        if (!element) return;
        setAutoScroll(element.scrollHeight - element.scrollTop - element.clientHeight < 24);
    };
    return { ref, onScroll };
}

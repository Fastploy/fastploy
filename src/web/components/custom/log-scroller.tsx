import { IconArrowDown } from "@tabler/icons-react";
import { type CSSProperties, type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/web/components/ui/button";
import { cn } from "@/web/lib/utils/utils";

/** How close to the end counts as reading the newest line, so a fraction of a row left over still follows. */
const FOLLOW_SLACK_PX = 24;

/**
 * Keeps a log at its end until the reader scrolls up, and again once they scroll back down or ask for the latest. The
 * end moves without a new line too: a row off-screen counts as one line tall until it is drawn, a panel narrows and
 * its lines wrap. So it follows the size of the content as well as `newest`, and only a scroll above where it last put
 * the log is the reader's.
 */
function useFollow(logRef: RefObject<HTMLDivElement | null>, newest: unknown, follow: boolean) {
    const contentRef = useRef<HTMLDivElement>(null);
    const pinnedAt = useRef(0);
    const [following, setFollowing] = useState(true);
    const pinned = follow && following;

    const toEnd = useCallback(() => {
        const log = logRef.current;
        if (!log) return;
        log.scrollTop = log.scrollHeight;
        pinnedAt.current = log.scrollTop;
    }, [logRef]);

    useEffect(() => {
        if (pinned && newest !== undefined) toEnd();
    }, [pinned, newest, toEnd]);

    useEffect(() => {
        const log = logRef.current;
        const content = contentRef.current;
        if (!pinned || !log || !content) return;
        const observer = new ResizeObserver(() => {
            // A reader who has just begun to scroll up is not pulled back by the rows that draws.
            if (log.scrollTop >= pinnedAt.current) toEnd();
        });
        observer.observe(log);
        observer.observe(content);
        return () => observer.disconnect();
    }, [pinned, logRef, toEnd]);

    const onScroll = () => {
        const log = logRef.current;
        if (!log) return;
        const below = log.scrollHeight - log.scrollTop - log.clientHeight;
        if (below <= 1) pinnedAt.current = log.scrollTop;
        if (below < FOLLOW_SLACK_PX) setFollowing(true);
        else if (log.scrollTop < pinnedAt.current) setFollowing(false);
    };
    const jumpToLatest = () => {
        toEnd();
        setFollowing(true);
        // The button leaves with the jump; the keyboard goes on from the log.
        logRef.current?.focus({ preventScroll: true });
    };
    return { contentRef, onScroll, away: follow && !following, jumpToLatest };
}

/**
 * The scrolling box of every log. It opens at the newest line and follows it; once the reader scrolls up it stays
 * there and offers the way back.
 */
export function LogScroller({
    label,
    newest,
    follow = true,
    logRef,
    className,
    style,
    children,
}: {
    label: string;
    /** Changes with each new line; undefined while there is none. */
    newest: unknown;
    /** False for a log that has ended, which opens at its top. */
    follow?: boolean;
    /** Given by a page that scrolls the log itself. */
    logRef?: RefObject<HTMLDivElement | null>;
    className?: string;
    style?: CSSProperties;
    children: ReactNode;
}) {
    const ownRef = useRef<HTMLDivElement>(null);
    const ref = logRef ?? ownRef;
    const { contentRef, onScroll, away, jumpToLatest } = useFollow(ref, newest, follow);
    return (
        <div
            ref={ref}
            onScroll={onScroll}
            style={style}
            // Positioned, so the lines' screen reader words scroll with them instead of making the page taller.
            className={cn("relative focus-visible:focus-ring-inset", className)}
            role="log"
            aria-label={label}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard scrolls a log it can focus.
            tabIndex={0}
        >
            {/* Full height while empty, which centres what the log says instead. */}
            <div ref={contentRef} className={cn("@container", newest === undefined && "h-full")}>
                {children}
            </div>
            {away && (
                <div className="sticky bottom-0 left-0 z-raised flex h-0 items-end justify-center">
                    <Button
                        variant="outline"
                        size="sm"
                        className="bg-popover font-sans shadow-lg"
                        onClick={jumpToLatest}
                    >
                        <IconArrowDown aria-hidden="true" />
                        Jump to latest
                    </Button>
                </div>
            )}
        </div>
    );
}

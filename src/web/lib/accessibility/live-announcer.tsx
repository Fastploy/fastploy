import { createContext, type ReactNode, use, useCallback, useRef, useState } from "react";

type Politeness = "polite" | "assertive";
type Announce = (message: string, politeness?: Politeness) => void;

const AnnounceContext = createContext<Announce>(() => undefined);

/** How long a region stays empty before a message, so a screen reader announces the same message again. */
const CLEAR_MS = 50;

/**
 * Screen reader announcements for what changes without a page load, such as a saved setting or a Deployment that
 * finished: one polite and one assertive `aria-live` region, which mutations and live changes announce through.
 */
export function LiveAnnouncer({ children }: { children: ReactNode }) {
    const [messages, setMessages] = useState<Record<Politeness, string>>({ polite: "", assertive: "" });
    const timers = useRef<Partial<Record<Politeness, ReturnType<typeof setTimeout>>>>({});
    const announce = useCallback<Announce>((message, politeness = "polite") => {
        clearTimeout(timers.current[politeness]);
        setMessages((current) => ({ ...current, [politeness]: "" }));
        timers.current[politeness] = setTimeout(
            () => setMessages((current) => ({ ...current, [politeness]: message })),
            CLEAR_MS,
        );
    }, []);
    return (
        <AnnounceContext value={announce}>
            {children}
            <div aria-live="polite" aria-atomic="true" className="sr-only" data-testid="live-polite">
                {messages.polite}
            </div>
            <div aria-live="assertive" aria-atomic="true" className="sr-only" data-testid="live-assertive">
                {messages.assertive}
            </div>
        </AnnounceContext>
    );
}

/** Announces a message to screen readers, politely unless it needs attention now. */
export function useAnnounce(): Announce {
    return use(AnnounceContext);
}

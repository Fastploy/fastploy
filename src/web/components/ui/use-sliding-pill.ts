import * as React from "react";

const CHOSEN = ':scope > [data-state="active"], :scope > [aria-selected="true"], :scope > [aria-current="page"]';

/**
 * Places a segmented control's `.seg-pill` under its chosen option and slides it when the choice changes (the
 * design's `.seg`). It watches the options' state attributes and the list's size, so a Radix tab list, radio
 * labels and links all work without telling it what was chosen. Until it has placed the pill, the chosen option
 * carries the same fill in CSS, so the first paint is already right and nothing moves.
 */
export function useSlidingPill<T extends HTMLElement>() {
    const listRef = React.useRef<T>(null);
    const pillRef = React.useRef<HTMLSpanElement>(null);
    React.useLayoutEffect(() => {
        const list = listRef.current;
        const pill = pillRef.current;
        if (!list || !pill) return;
        const place = () => {
            const chosen = list.querySelector<HTMLElement>(CHOSEN);
            if (!chosen) {
                pill.removeAttribute("style");
                return;
            }
            pill.style.left = `${chosen.offsetLeft}px`;
            pill.style.width = `${chosen.offsetWidth}px`;
        };
        place();
        // Without ResizeObserver (a test DOM) the pill is placed once; the CSS fallback still marks the choice.
        if (typeof ResizeObserver === "undefined") return;
        const resized = new ResizeObserver(place);
        resized.observe(list);
        const changed = new MutationObserver(place);
        changed.observe(list, {
            subtree: true,
            attributes: true,
            attributeFilter: ["data-state", "aria-selected", "aria-current"],
        });
        return () => {
            resized.disconnect();
            changed.disconnect();
        };
    }, []);
    return { listRef, pillRef };
}

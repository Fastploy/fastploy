/** How long after the last scroll event an area still counts as scrolling. */
const SCROLL_SETTLE_MS = 800;

/**
 * Marks each element `data-scrolling` while it scrolls, the document's scroller included, so its
 * scrollbar shows while in use and fades once it settles ("Scrollbars" in globals.css). Returns the
 * cleanup.
 */
export function watchScrollActivity(document: Document) {
    const timers = new Map<Element, ReturnType<typeof setTimeout>>();
    const onScroll = (event: Event) => {
        const element = event.target instanceof Element ? event.target : document.documentElement;
        const timer = timers.get(element);
        if (timer === undefined) element.setAttribute("data-scrolling", "");
        else clearTimeout(timer);
        timers.set(
            element,
            setTimeout(() => {
                element.removeAttribute("data-scrolling");
                timers.delete(element);
            }, SCROLL_SETTLE_MS),
        );
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
        document.removeEventListener("scroll", onScroll, { capture: true });
        for (const [element, timer] of timers) {
            clearTimeout(timer);
            element.removeAttribute("data-scrolling");
        }
    };
}

/**
 * Scrolls only the section's own scroll container. `scrollIntoView` would also scroll every clipped
 * ancestor, shifting the canvas panel out of its frame and leaving a gap under it.
 */
export function scrollToSection(element: HTMLElement | null) {
    if (!element) return;
    const scroller = scrollParent(element);
    const offset = Number.parseFloat(getComputedStyle(element).scrollMarginTop) || 0;
    const scrollerTop = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const top = element.getBoundingClientRect().top - scrollerTop + scroller.scrollTop - offset;
    scroller.scrollTo({ top, behavior: "smooth" });
}

/** The nearest ancestor that scrolls, or the page. */
export function scrollParent(element: HTMLElement): Element {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent;
    }
    return document.scrollingElement ?? document.documentElement;
}

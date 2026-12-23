import { useEffect, useRef } from "react";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";

/** How long a new page may take to render its title before focus stays where it is. */
const WAIT_FOR_TITLE_MS = 2_000;

const pageTitle = () => document.querySelector<HTMLElement>("main h1, h1");

function focusTitle(title: HTMLElement) {
    // A heading takes focus only when asked, and shows no ring: focus moved there, the person did not tab to it.
    if (!title.hasAttribute("tabindex")) title.setAttribute("tabindex", "-1");
    title.classList.add("outline-none");
    title.focus({ preventScroll: true });
}

/**
 * Moves focus to the page title after a client navigation, so a screen reader reads the new page from its start and
 * the next Tab begins there. The first page load leaves focus to the browser. A page whose title renders later, after
 * its data, gets focus once the title appears.
 */
function useRouteFocus() {
    const pathname = usePageLocation((location) => location.pathname);
    // The path focus last moved for; the first page load is the browser's.
    const focusedFor = useRef(pathname);
    useEffect(() => {
        if (focusedFor.current === pathname) return;
        focusedFor.current = pathname;
        const title = pageTitle();
        if (title) {
            focusTitle(title);
            return;
        }
        const observer = new MutationObserver(() => {
            const appeared = pageTitle();
            if (!appeared) return;
            observer.disconnect();
            focusTitle(appeared);
        });
        observer.observe(document.body, { childList: true, subtree: true });
        const stop = setTimeout(() => observer.disconnect(), WAIT_FOR_TITLE_MS);
        return () => {
            clearTimeout(stop);
            observer.disconnect();
        };
    }, [pathname]);
}

/** Moves focus to the page title once what held it is gone, so the next Tab does not start over from the frame. */
export function focusPageTitle() {
    const title = pageTitle();
    if (title && document.activeElement === document.body) focusTitle(title);
}

export function RouteFocus() {
    useRouteFocus();
    return null;
}

import { useLocation } from "@tanstack/react-router";
import { createContext, type ReactNode, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SCRIM_CLASS } from "@/web/components/ui/overlay";
import { PHONE_QUERY, useIsCanvasRoute } from "@/web/lib/hooks/use-project-route";
import {
    rememberPref,
    SIDEBAR_COLLAPSED_COOKIE,
    SIDEBAR_WIDTH_COOKIE,
    type SidebarPrefs,
} from "@/web/lib/utils/browser-prefs.utils";
import { cn } from "@/web/lib/utils/utils";

const MIN_WIDTH = 220;
const MAX_WIDTH = 400;
const DEFAULT_WIDTH = 248;

const clamp = (width: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width));

interface FrameState {
    sidebarHidden: boolean;
    toggleSidebar: () => void;
}

const FrameContext = createContext<FrameState>({ sidebarHidden: false, toggleSidebar: () => {} });

export const useAppFrame = () => use(FrameContext);

/** Whether the screen is phone-sized, and whether the first check has run (animate only after it). */
function useNarrowScreen() {
    const [narrow, setNarrow] = useState(false);
    const [ready, setReady] = useState(false);
    useEffect(() => {
        const media = window.matchMedia(PHONE_QUERY);
        const sync = () => setNarrow(media.matches);
        sync();
        media.addEventListener("change", sync);
        const raf = requestAnimationFrame(() => setReady(true));
        return () => {
            media.removeEventListener("change", sync);
            cancelAnimationFrame(raf);
        };
    }, []);
    return { narrow, ready };
}

/** The floating sidebar on a phone, closed again after every navigation. */
function useOverlay(pathname: string) {
    const [overlayOpen, setOverlayOpen] = useState(false);
    // Adjusted during render, no effect needed.
    const [lastPath, setLastPath] = useState(pathname);
    if (pathname !== lastPath) {
        setLastPath(pathname);
        setOverlayOpen(false);
    }
    return [overlayOpen, setOverlayOpen] as const;
}

/** The sidebar's width, remembered, and the drag and keyboard handlers of its edge. */
function useSidebarWidth(initial: number, frame: React.RefObject<HTMLDivElement | null>) {
    const [width, setWidth] = useState(() => clamp(initial || DEFAULT_WIDTH));
    const [dragging, setDragging] = useState(false);
    // While dragging, the width goes straight to a CSS variable; React state follows on release.
    const dragWidth = useRef(width);

    function resizeTo(next: number) {
        const value = clamp(next);
        setWidth(value);
        rememberPref(SIDEBAR_WIDTH_COOKIE, String(value));
    }

    const handleProps = {
        onPointerDown(event: React.PointerEvent<HTMLHRElement>) {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            dragWidth.current = width;
            setDragging(true);
        },
        onPointerMove(event: React.PointerEvent<HTMLHRElement>) {
            if (!dragging) return;
            dragWidth.current = clamp(event.clientX);
            frame.current?.style.setProperty("--sidebar-width", `${dragWidth.current}px`);
        },
        onPointerUp() {
            if (!dragging) return;
            setDragging(false);
            resizeTo(dragWidth.current);
        },
        onKeyDown(event: React.KeyboardEvent<HTMLHRElement>) {
            if (event.key === "ArrowLeft") resizeTo(width - 16);
            if (event.key === "ArrowRight") resizeTo(width + 16);
        },
    };
    return { width, dragging, handleProps };
}

/**
 * Sidebar geometry. Wide screens: resizable and foldable, both remembered; the Project canvas
 * starts folded and does not remember, so it keeps the room. Narrow screens: the sidebar floats
 * over the page and closes after navigation.
 */
function useSidebarLayout(prefs: SidebarPrefs) {
    const pathname = useLocation({ select: (location) => location.pathname });
    const isCanvas = useIsCanvasRoute();
    const [collapsed, setCollapsed] = useState(prefs.collapsed);
    const [canvasOpen, setCanvasOpen] = useState(false);
    const { narrow, ready } = useNarrowScreen();
    const [overlayOpen, setOverlayOpen] = useOverlay(pathname);
    const frame = useRef<HTMLDivElement>(null);
    const { width, dragging, handleProps } = useSidebarWidth(prefs.width, frame);

    const toggle = useCallback(() => {
        if (narrow) return setOverlayOpen((open) => !open);
        if (isCanvas) return setCanvasOpen((open) => !open);
        setCollapsed((value) => {
            rememberPref(SIDEBAR_COLLAPSED_COOKIE, value ? "0" : "1");
            return !value;
        });
    }, [narrow, isCanvas, setOverlayOpen]);

    const hidden = narrow ? !overlayOpen : isCanvas ? !canvasOpen : collapsed;
    return { width, hidden, narrow, overlayOpen, dragging, ready, frame, toggle, handleProps };
}

/**
 * The workspace frame: the resizable, foldable sidebar beside the inset canvas that holds the page. On a phone the
 * sidebar is a drawer from the left, behind the breadcrumb bar's menu button.
 */
export function AppFrame({
    prefs,
    sidebar,
    children,
}: {
    prefs: SidebarPrefs;
    sidebar: ReactNode;
    children: ReactNode;
}) {
    const layout = useSidebarLayout(prefs);
    const { toggle } = layout;
    const frameContext = useMemo(
        () => ({ sidebarHidden: layout.hidden, toggleSidebar: toggle }),
        [layout.hidden, toggle],
    );

    useEffect(() => {
        function onKey(event: KeyboardEvent) {
            if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
            if (event.key.toLowerCase() !== "b") return;
            event.preventDefault();
            toggle();
        }
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [toggle]);

    // Phones are laid out by CSS breakpoints, so the first paint is right before the narrow check runs.
    const asideWidth = layout.narrow || !layout.hidden ? "var(--sidebar-width)" : 0;

    return (
        <FrameContext value={frameContext}>
            <div
                ref={layout.frame}
                className="flex min-h-svh bg-sidebar"
                style={{ "--sidebar-width": `${layout.width}px` } as React.CSSProperties}
            >
                {layout.narrow && layout.overlayOpen && (
                    <button
                        type="button"
                        aria-label="Close sidebar"
                        className={cn(SCRIM_CLASS, "z-overlay")}
                        onClick={toggle}
                    />
                )}
                <aside
                    aria-label="Sidebar"
                    inert={layout.hidden}
                    style={{ width: asideWidth }}
                    className={cn(
                        "sticky top-0 h-svh shrink-0 overflow-hidden bg-sidebar max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-dialog max-md:shadow-lg",
                        layout.ready && !layout.dragging && "transition-[width,translate] duration-base ease-enter",
                        !layout.overlayOpen && "max-md:invisible max-md:-translate-x-full",
                    )}
                >
                    {/* Fixed inner width: folding clips the column instead of reflowing it. */}
                    <div style={{ width: "var(--sidebar-width)" }} className="h-full">
                        {sidebar}
                    </div>
                </aside>
                {!layout.narrow && !layout.hidden && (
                    <hr
                        aria-orientation="vertical"
                        aria-label="Resize sidebar"
                        aria-valuemin={MIN_WIDTH}
                        aria-valuemax={MAX_WIDTH}
                        aria-valuenow={layout.width}
                        tabIndex={0}
                        {...layout.handleProps}
                        className="sticky top-3 -mr-2 h-[calc(100svh-1.5rem)] w-2 shrink-0 max-md:hidden cursor-col-resize border-x-[3.5px] border-transparent bg-clip-padding outline-none transition-colors duration-fast hover:bg-sidebar-active focus-visible:bg-brand active:bg-brand"
                    />
                )}
                {/* Clip, not hide: a hidden overflow would stop the breadcrumb bar and page indexes sticking. */}
                <main className="page-frame relative flex min-h-svh min-w-0 flex-1 flex-col overflow-x-clip bg-background md:m-2 md:min-h-[calc(100svh-1rem)] md:rounded-2xl md:shadow-hairline">
                    {children}
                </main>
            </div>
        </FrameContext>
    );
}

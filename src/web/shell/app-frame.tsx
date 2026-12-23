import { useLocation } from "@tanstack/react-router";
import {
    createContext,
    type ReactNode,
    type RefObject,
    use,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { PHONE_QUERY, useIsCanvasRoute } from "@/web/lib/hooks/use-project-route";
import { useResizeHandle } from "@/web/lib/hooks/use-resize-handle";
import { foldsSidebar, overlayOpen, togglesSidebar } from "@/web/lib/palette/use-palette-shortcuts";
import {
    rememberPref,
    SIDEBAR_COLLAPSED_COOKIE,
    SIDEBAR_WIDTH_COOKIE,
    type SidebarPrefs,
} from "@/web/lib/utils/browser-prefs.utils";
import { cn } from "@/web/lib/utils/utils";

/** The design's sidebar: 200–360px wide, 244 by default; dragged past 140px it folds to the rail. */
const MIN_WIDTH = 200;
const MAX_WIDTH = 360;
const DEFAULT_WIDTH = 244;
const FOLD_AT = 140;
/** Narrower than this, a window starts with the rail, as the design's does. */
const RAIL_QUERY = "(max-width: 1099px)";

const clamp = (width: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));

interface FrameState {
    /** The sidebar is the rail of icons. */
    rail: boolean;
    /** On a phone, the sidebar's drawer is open. */
    drawerOpen: boolean;
    /** Folds the sidebar to the rail or opens it again; on a phone, opens or closes the drawer. */
    toggleSidebar: () => void;
}

const FrameContext = createContext<FrameState>({ rail: false, drawerOpen: false, toggleSidebar: () => {} });

export const useAppFrame = () => use(FrameContext);

/** Whether a media query matches, read at once (the dashboard renders in the browser only), then followed. */
function useMedia(query: string) {
    const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
    useEffect(() => {
        const media = window.matchMedia(query);
        const sync = () => setMatches(media.matches);
        sync();
        media.addEventListener("change", sync);
        return () => media.removeEventListener("change", sync);
    }, [query]);
    return matches;
}

/** True from the frame after the first paint: the sidebar animates only once it stands where it belongs. */
function useReady() {
    const [ready, setReady] = useState(false);
    useEffect(() => {
        const raf = requestAnimationFrame(() => requestAnimationFrame(() => setReady(true)));
        return () => cancelAnimationFrame(raf);
    }, []);
    return ready;
}

/** The drawer on a phone, closed again after every navigation. */
function useDrawer(pathname: string) {
    const [open, setOpen] = useState(false);
    // Adjusted during render, no effect needed.
    const [lastPath, setLastPath] = useState(pathname);
    if (pathname !== lastPath) {
        setLastPath(pathname);
        setOpen(false);
    }
    return [open, setOpen] as const;
}

/**
 * The open drawer takes the focus and gives it back to the top bar's menu button once it closes; Escape closes it, as
 * the design's does.
 */
function useDrawerFocus(open: boolean, nav: RefObject<HTMLElement | null>, close: () => void) {
    const wasOpen = useRef(open);
    useEffect(() => {
        if (open) nav.current?.querySelector<HTMLElement>("a[href], button:not([disabled])")?.focus();
        else if (wasOpen.current && nav.current?.contains(document.activeElement))
            document.querySelector<HTMLElement>(".menu-toggle")?.focus();
        wasOpen.current = open;
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            // Escape in a menu or dialog inside the drawer closes that first.
            if (event.key === "Escape" && !event.defaultPrevented && !overlayOpen()) close();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open, nav, close]);
}

/**
 * Rail or full. The Project canvas and a window under 1100px start with the rail; elsewhere the person's choice is
 * remembered. Folding or opening it holds until the page changes between the canvas and the rest.
 */
function useRail(prefs: SidebarPrefs, isCanvas: boolean) {
    const narrowWindow = useMedia(RAIL_QUERY);
    const [remembered, setRemembered] = useState(prefs.collapsed);
    const [override, setOverride] = useState<boolean>();
    const [lastCanvas, setLastCanvas] = useState(isCanvas);
    if (isCanvas !== lastCanvas) {
        setLastCanvas(isCanvas);
        setOverride(undefined);
    }
    const rail = override ?? (isCanvas || remembered || narrowWindow);
    const setRail = useCallback(
        (next: boolean) => {
            setOverride(next);
            if (isCanvas) return;
            setRemembered(next);
            rememberPref(SIDEBAR_COLLAPSED_COOKIE, next ? "1" : "0");
        },
        [isCanvas],
    );
    return [rail, setRail] as const;
}

/** The sidebar's width, moved at the seam and remembered in this browser; dragged past 140px it folds to the rail. */
function useSidebarWidth(
    remembered: number,
    frame: RefObject<HTMLDivElement | null>,
    rail: boolean,
    setRail: (rail: boolean) => void,
) {
    const [width, setWidth] = useState(() => clamp(remembered || DEFAULT_WIDTH));
    const handle = useResizeHandle({
        width,
        min: MIN_WIDTH,
        max: MAX_WIDTH,
        initial: DEFAULT_WIDTH,
        growsToward: "right",
        widthAt: (x) => x - (frame.current?.getBoundingClientRect().left ?? 0),
        draw: (next) => frame.current?.style.setProperty("--sidebar", `${next}px`),
        commit: (next) => {
            setWidth(next);
            rememberPref(SIDEBAR_WIDTH_COOKIE, String(next));
        },
        fold: { folded: rail, below: FOLD_AT, setFolded: setRail },
    });
    return { width, ...handle };
}

type HandleProps = ReturnType<typeof useSidebarWidth>["handleProps"];

/** ⌘B, or [ outside a field, folds the sidebar to the rail and back. */
function useToggleKeys(toggle: () => void) {
    useEffect(() => {
        function onKey(event: KeyboardEvent) {
            if (!togglesSidebar(event) && !foldsSidebar(event)) return;
            event.preventDefault();
            toggle();
        }
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [toggle]);
}

/** What the frame knows about its sidebar: phone drawer or desktop sidebar, rail or full, and its width. */
function useFrameState(
    prefs: SidebarPrefs,
    frame: RefObject<HTMLDivElement | null>,
    nav: RefObject<HTMLElement | null>,
) {
    const pathname = useLocation({ select: (location) => location.pathname });
    const isCanvas = useIsCanvasRoute();
    const phone = useMedia(PHONE_QUERY);
    const [drawerOpen, setDrawerOpen] = useDrawer(pathname);
    const [rail, setRail] = useRail(prefs, isCanvas);
    const resize = useSidebarWidth(prefs.width, frame, rail, setRail);
    const shownAsRail = rail && !phone;

    const toggleSidebar = useCallback(() => {
        if (phone) setDrawerOpen((open) => !open);
        else setRail(!rail);
    }, [phone, rail, setRail, setDrawerOpen]);
    const closeDrawer = useCallback(() => setDrawerOpen(false), [setDrawerOpen]);
    const shownDrawer = phone && drawerOpen;
    useToggleKeys(toggleSidebar);
    useDrawerFocus(shownDrawer, nav, closeDrawer);
    const context = useMemo(
        () => ({ rail: shownAsRail, drawerOpen: shownDrawer, toggleSidebar }),
        [shownAsRail, shownDrawer, toggleSidebar],
    );
    return {
        phone,
        drawerOpen: shownDrawer,
        closeDrawer,
        shownAsRail,
        context,
        ...resize,
    };
}

/** The seam between the sidebar and the page: drag or arrow keys to resize, Enter to fold. */
function ResizeHandle({ width, rail, handleProps }: { width: number; rail: boolean; handleProps: HandleProps }) {
    return (
        <hr
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            aria-valuemin={MIN_WIDTH}
            aria-valuemax={MAX_WIDTH}
            aria-valuenow={rail ? MIN_WIDTH : width}
            className="sb-resize"
            {...handleProps}
        />
    );
}

/**
 * The workspace frame, the design's shell: the sidebar on the frame (or its rail of icons), the seam that resizes
 * it, and the content panel inset with one hairline. On a phone the sidebar is a drawer from the left, behind the
 * top bar's menu button.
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
    const ready = useReady();
    const frame = useRef<HTMLDivElement>(null);
    const nav = useRef<HTMLElement>(null);
    const { phone, drawerOpen, closeDrawer, shownAsRail, context, width, resizing, handleProps } = useFrameState(
        prefs,
        frame,
        nav,
    );

    return (
        <FrameContext value={context}>
            <div
                ref={frame}
                className={cn("app", resizing && "resizing", drawerOpen && "drawer-open")}
                data-sidebar={shownAsRail ? "rail" : "full"}
                data-ready={ready || undefined}
                style={{ "--sidebar": `${width}px` } as React.CSSProperties}
            >
                {drawerOpen && (
                    <button type="button" aria-label="Close navigation" className="sb-scrim" onClick={closeDrawer} />
                )}
                <nav ref={nav} aria-label="Main" className="sidebar" inert={phone && !drawerOpen}>
                    {sidebar}
                </nav>
                {!phone && <ResizeHandle width={width} rail={shownAsRail} handleProps={handleProps} />}
                {/* One screen tall: only its page (`.content`) scrolls, so its corners and the sidebar stay put. */}
                <main className="main page-frame">{children}</main>
            </div>
        </FrameContext>
    );
}

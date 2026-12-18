import { IconLockFilled, IconMinus, IconPlus, IconSitemapFilled, IconZoomScanFilled } from "@tabler/icons-react";
import { useOptionsStore, useReactFlow, useReactFlowStoreApi, useViewportStore } from "@xyflow/react";
import { type ReactNode, useEffect, useEffectEvent } from "react";
import { IconLockOpenGlyph } from "@/web/components/custom/product-icons";
import { Kbd } from "@/web/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { isCanvasKey } from "./graph-controls.utils";

function HudTip({ label, shortcut, children }: { label: string; shortcut?: string; children: ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent side="top" className="flex items-center gap-2">
                {label}
                {shortcut && <Kbd>{shortcut}</Kbd>}
            </TooltipContent>
        </Tooltip>
    );
}

/** The canvas's keys: + and - zoom, F (or 0) fits everything on screen. */
const CANVAS_SHORTCUTS = { zoomIn: "+", zoomOut: "−", fit: "F" } as const;

/** How long Fit everything takes to move the canvas. */
const FIT_MS = 400;

function useCanvasShortcuts(actions: { zoomIn: () => void; zoomOut: () => void; fit: () => void }) {
    const onKey = useEffectEvent((event: KeyboardEvent) => {
        if (!isCanvasKey(event)) return;
        const keys: Record<string, (() => void) | undefined> = {
            "+": actions.zoomIn,
            "=": actions.zoomIn,
            "-": actions.zoomOut,
            "0": actions.fit,
            f: actions.fit,
            F: actions.fit,
        };
        const action = keys[event.key];
        if (!action) return;
        event.preventDefault();
        action();
    });
    useEffect(() => {
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);
}

/**
 * The zoom bar at the canvas's bottom left: out, the zoom that resets to 100%, in, and fit everything. `onZoom` hears
 * each zoom the person chose.
 */
function ZoomBar({ fit, onZoom }: { fit: () => void; onZoom?: () => void }) {
    const flow = useReactFlow();
    const zoom = useViewportStore((state) => state.transform[2]);
    const minZoom = useOptionsStore((state) => state.minZoom);
    const maxZoom = useOptionsStore((state) => state.maxZoom);
    const chosen = (change: () => Promise<boolean>) => () => {
        onZoom?.();
        void change();
    };
    const zoomIn = chosen(() => flow.zoomIn({ duration: 200 }));
    const zoomOut = chosen(() => flow.zoomOut({ duration: 200 }));
    const zoomTo100 = chosen(() => flow.zoomTo(1, { duration: 200 }));
    useCanvasShortcuts({ zoomIn, zoomOut, fit });
    return (
        <div className="hud hud-zoom" role="toolbar" aria-label="Zoom">
            <HudTip label="Zoom out" shortcut={CANVAS_SHORTCUTS.zoomOut}>
                <button
                    type="button"
                    className="icon-btn"
                    aria-label="Zoom out"
                    disabled={zoom <= minZoom}
                    onClick={zoomOut}
                >
                    <IconMinus aria-hidden="true" />
                </button>
            </HudTip>
            <HudTip label="Reset to 100%">
                <button
                    type="button"
                    className="zoom-val"
                    aria-label={`Zoom ${Math.round(zoom * 100)}%, reset to 100%`}
                    onClick={zoomTo100}
                >
                    {Math.round(zoom * 100)}%
                </button>
            </HudTip>
            <HudTip label="Zoom in" shortcut={CANVAS_SHORTCUTS.zoomIn}>
                <button
                    type="button"
                    className="icon-btn"
                    aria-label="Zoom in"
                    disabled={zoom >= maxZoom}
                    onClick={zoomIn}
                >
                    <IconPlus aria-hidden="true" />
                </button>
            </HudTip>
            <span className="vr" aria-hidden="true" />
            <HudTip label="Fit everything" shortcut={CANVAS_SHORTCUTS.fit}>
                <button type="button" className="icon-btn" aria-label="Fit everything" onClick={fit}>
                    <IconZoomScanFilled aria-hidden="true" />
                </button>
            </HudTip>
        </div>
    );
}

/** Tidy and Lock, the dock's layout controls. */
function LayoutControls({ onTidy }: { onTidy?: () => void }) {
    const { optionsStore } = useReactFlowStoreApi();
    const interactive = useOptionsStore(
        (state) => state.nodesDraggable || state.nodesConnectable || state.elementsSelectable,
    );
    const lockLabel = interactive ? "Lock layout" : "Unlock layout";
    return (
        <>
            {onTidy && (
                <HudTip label="Tidy layout">
                    <button type="button" className="icon-btn" aria-label="Tidy layout" onClick={onTidy}>
                        <IconSitemapFilled aria-hidden="true" />
                    </button>
                </HudTip>
            )}
            <HudTip label={lockLabel}>
                <button
                    type="button"
                    className="icon-btn"
                    aria-label={lockLabel}
                    aria-pressed={!interactive}
                    onClick={() =>
                        optionsStore.setState({
                            nodesDraggable: !interactive,
                            nodesConnectable: false,
                            elementsSelectable: !interactive,
                        })
                    }
                >
                    {interactive ? <IconLockOpenGlyph aria-hidden="true" /> : <IconLockFilled aria-hidden="true" />}
                </button>
            </HudTip>
        </>
    );
}

/**
 * The canvas's glass HUD, as the design lays it out: the zoom bar at the bottom left, the dock in the middle with what
 * the page adds (New and its shortcuts) then Tidy and Lock, and the traffic legend at the bottom right.
 */
export function GraphControls({
    fitCanvas,
    onTidy,
    onZoom,
    onFit,
    dock,
}: {
    /** Fits the Apps the page's own way, over the given milliseconds, in place of React Flow's fit. */
    fitCanvas?: (duration: number) => void;
    onTidy?: () => void;
    onZoom?: () => void;
    /** Hears Fit everything, before the canvas fits. */
    onFit?: () => void;
    /** The page's own dock items, before the layout controls. */
    dock?: ReactNode;
}) {
    const { fitView } = useReactFlow();
    const fit = () => {
        onFit?.();
        if (fitCanvas) fitCanvas(FIT_MS);
        else void fitView({ maxZoom: 1, duration: FIT_MS });
    };
    return (
        <>
            <ZoomBar fit={fit} onZoom={onZoom} />
            <div className="hud hud-dock" role="toolbar" aria-label="Canvas tools">
                {dock && (
                    <>
                        {dock}
                        <span className="vr" aria-hidden="true" />
                    </>
                )}
                <LayoutControls onTidy={onTidy} />
            </div>
            <div className="hud hud-legend">
                <span>
                    <span className="ln" />
                    Public traffic
                </span>
                <span>
                    <span className="ln priv" />
                    Private
                </span>
            </div>
        </>
    );
}

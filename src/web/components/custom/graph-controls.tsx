import { IconFocus2, IconHelpCircle, IconLock, IconLockOpen, IconMinus, IconPlus, IconWand } from "@tabler/icons-react";
import {
    ControlButton,
    type FitViewOptions,
    Panel,
    useOptionsStore,
    useReactFlow,
    useReactFlowStoreApi,
    useViewportStore,
} from "@xyflow/react";
import { type ReactNode, useEffect, useEffectEvent } from "react";
import { Kbd } from "@/web/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";

function ControlTip({ label, shortcut, children }: { label: string; shortcut?: string; children: ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent side="right" className="flex items-center gap-2">
                {label}
                {shortcut && <Kbd>{shortcut}</Kbd>}
            </TooltipContent>
        </Tooltip>
    );
}

/** The canvas's keys: + and - zoom, 0 fits everything on screen. */
const CANVAS_SHORTCUTS = { zoomIn: "+", zoomOut: "-", fit: "0" } as const;

/** A key pressed on the page, not typed into a field or a dialog. */
const isCanvasKey = (event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    return (
        !event.defaultPrevented &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !target?.closest("input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu']")
    );
};

function useCanvasShortcuts(actions: { zoomIn: () => void; zoomOut: () => void; fit: () => void }) {
    const onKey = useEffectEvent((event: KeyboardEvent) => {
        if (!isCanvasKey(event)) return;
        const keys: Record<string, (() => void) | undefined> = {
            "+": actions.zoomIn,
            "=": actions.zoomIn,
            "-": actions.zoomOut,
            [CANVAS_SHORTCUTS.fit]: actions.fit,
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

/** Canvas controls, grouped the way people use them: view, layout, then help. */
export function GraphControls({
    fitPadding,
    onTidy,
    legend,
}: {
    fitPadding?: FitViewOptions["padding"];
    onTidy?: () => void;
    legend?: ReactNode;
}) {
    const { zoomIn, zoomOut, fitView } = useReactFlow();
    const { optionsStore } = useReactFlowStoreApi();
    const interactive = useOptionsStore(
        (state) => state.nodesDraggable || state.nodesConnectable || state.elementsSelectable,
    );
    const zoom = useViewportStore((state) => state.transform[2]);
    const minZoom = useOptionsStore((state) => state.minZoom);
    const maxZoom = useOptionsStore((state) => state.maxZoom);
    const minZoomReached = zoom <= minZoom;
    const maxZoomReached = zoom >= maxZoom;
    const fit = () => void fitView({ padding: fitPadding, maxZoom: 1, duration: 400 });
    useCanvasShortcuts({
        zoomIn: () => void zoomIn({ duration: 200 }),
        zoomOut: () => void zoomOut({ duration: 200 }),
        fit,
    });

    return (
        <Panel position="bottom-left" className="fastploy-flow-controls" aria-label="Canvas controls">
            <div className="canvas-control-group">
                <ControlTip label="Zoom in" shortcut={CANVAS_SHORTCUTS.zoomIn}>
                    <ControlButton
                        aria-label="Zoom in"
                        disabled={maxZoomReached}
                        onClick={() => void zoomIn({ duration: 200 })}
                    >
                        <IconPlus />
                    </ControlButton>
                </ControlTip>
                <ControlTip label="Zoom out" shortcut={CANVAS_SHORTCUTS.zoomOut}>
                    <ControlButton
                        aria-label="Zoom out"
                        disabled={minZoomReached}
                        onClick={() => void zoomOut({ duration: 200 })}
                    >
                        <IconMinus />
                    </ControlButton>
                </ControlTip>
                <ControlTip label="Fit to screen" shortcut={CANVAS_SHORTCUTS.fit}>
                    <ControlButton aria-label="Fit to screen" onClick={fit}>
                        <IconFocus2 />
                    </ControlButton>
                </ControlTip>
            </div>
            <div className="canvas-control-group">
                {onTidy && (
                    <ControlTip label="Tidy up layout">
                        <ControlButton aria-label="Tidy up layout" onClick={onTidy}>
                            <IconWand />
                        </ControlButton>
                    </ControlTip>
                )}
                <ControlTip label={interactive ? "Lock canvas" : "Unlock canvas"}>
                    <ControlButton
                        aria-label={interactive ? "Lock canvas" : "Unlock canvas"}
                        aria-pressed={!interactive}
                        onClick={() =>
                            optionsStore.setState({
                                nodesDraggable: !interactive,
                                nodesConnectable: false,
                                elementsSelectable: !interactive,
                            })
                        }
                    >
                        {interactive ? <IconLockOpen /> : <IconLock />}
                    </ControlButton>
                </ControlTip>
            </div>
            {legend && (
                <div className="canvas-control-group">
                    <Popover>
                        <ControlTip label="Shortcuts and key">
                            <PopoverTrigger asChild>
                                <ControlButton aria-label="Shortcuts and key">
                                    <IconHelpCircle />
                                </ControlButton>
                            </PopoverTrigger>
                        </ControlTip>
                        <PopoverContent side="right" align="end" sideOffset={10} className="w-72">
                            {legend}
                        </PopoverContent>
                    </Popover>
                </div>
            )}
        </Panel>
    );
}

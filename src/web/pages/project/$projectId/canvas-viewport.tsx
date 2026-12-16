import { useNodesInitialized, useReactFlow, useViewportStore, type Viewport } from "@xyflow/react";
import { useEffect, useRef } from "react";
import { focusViewport } from "./project-network-graph.utils";

/** How long bringing an App into view pans the canvas, once the canvas shows. */
const FOCUS_PAN_MS = 400;

/**
 * Reports once the Apps are measured and the first fit has landed. Until then the canvas stays hidden,
 * so it never flashes at the default zoom.
 */
export function FirstFit({ onFitted }: { onFitted: () => void }) {
    const initialized = useNodesInitialized();
    useEffect(() => {
        if (!initialized) return;
        const frame = window.requestAnimationFrame(onFitted);
        return () => window.cancelAnimationFrame(frame);
    }, [initialized, onFitted]);
    return null;
}

/**
 * Brings the open App into the part of the canvas the panel leaves visible, only when it is out of view. While the
 * canvas is still hidden it centres the App at once, in view or not, so the canvas never pans as it appears. Later it pans, judging by
 * where a pan under way is headed rather than where it has got to: judged mid-pan, as when the canvas resized
 * meanwhile, the next pan kept the zoom the first one passed through, and the canvas landed slightly zoomed out.
 */
export function CanvasFocus({ appId, rightInset, shown }: { appId?: string; rightInset: number; shown: boolean }) {
    const initialized = useNodesInitialized();
    const { getInternalNode, setViewport, getViewport } = useReactFlow();
    const width = useViewportStore((state) => state.width);
    const height = useViewportStore((state) => state.height);
    const heading = useRef<Viewport | undefined>(undefined);
    useEffect(() => {
        if (!initialized || !appId) return;
        const from = heading.current ?? getViewport();
        // Hidden, it centres the App on every resize: the canvas can measure mid-way through the frame settling.
        const viewport = focusViewport(getInternalNode(appId), from, { width, height, rightInset }, !shown);
        if (!viewport) return;
        heading.current = viewport;
        // A pan the user interrupts ends too: the canvas is where they left it.
        void setViewport(viewport, { duration: shown ? FOCUS_PAN_MS : 0 }).then(() => {
            if (heading.current === viewport) heading.current = undefined;
        });
    }, [initialized, appId, width, height, rightInset, shown, getInternalNode, getViewport, setViewport]);
    return null;
}

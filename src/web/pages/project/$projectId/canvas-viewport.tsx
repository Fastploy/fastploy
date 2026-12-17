import { type OnMoveStart, useNodesInitialized, useReactFlow, useViewportStore, type Viewport } from "@xyflow/react";
import { useEffect, useMemo, useRef } from "react";
import { type CanvasFit, fitCanvas, focusViewport } from "./project-network-graph.utils";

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

/**
 * Whether the canvas still fits its Apps by itself: until the person pans or zooms it, and again once they ask for a
 * fit. React Flow starts a move with no event when the code moves the canvas, as a fit or a focus does.
 */
export function useAutoFit() {
    const held = useRef(false);
    return useMemo(() => {
        const onMoveStart: OnMoveStart = (event) => {
            if (event) held.current = true;
        };
        return {
            held,
            hold: () => {
                held.current = true;
            },
            release: () => {
                held.current = false;
            },
            onMoveStart,
        };
    }, []);
}

type AutoFit = ReturnType<typeof useAutoFit>;

/**
 * Fits the Apps into the part of the canvas the panel leaves visible once they are measured, and again whenever the
 * canvas changes size (the sidebar folds, the window resizes) or the panel closes. It leaves the canvas where the person
 * put it, and an open App to `CanvasFocus`.
 */
export function FitToCanvas({ fit, autoFit, appOpen }: { fit: CanvasFit; autoFit: AutoFit; appOpen: boolean }) {
    const initialized = useNodesInitialized();
    const flow = useReactFlow();
    const width = useViewportStore((state) => state.width);
    const height = useViewportStore((state) => state.height);
    useEffect(() => {
        if (!initialized || appOpen || autoFit.held.current) return;
        fitCanvas(flow, { width, height }, fit);
    }, [initialized, width, height, fit, appOpen, autoFit, flow]);
    return null;
}

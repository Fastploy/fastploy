import { createContext, useContext } from "react";

/**
 * The Project canvas's App panel, for content that can widen it to the whole canvas (long logs), and the place in its
 * head, under the App's name, where the App's summary line goes so it never scrolls under the head.
 */
export const CanvasPanelContext = createContext<{
    expanded: boolean;
    setExpanded: (expanded: boolean) => void;
    head?: HTMLElement | null;
} | null>(null);

/** Undefined outside the canvas, where the App page already has the full width. */
export const useCanvasPanel = () => useContext(CanvasPanelContext) ?? undefined;

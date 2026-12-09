import { createContext, useContext } from "react";

/** The Project canvas's App panel, for content that can widen it to the whole canvas (long logs). */
export const CanvasPanelContext = createContext<{ expanded: boolean; setExpanded: (expanded: boolean) => void } | null>(
    null,
);

/** Undefined outside the canvas, where the App page already has the full width. */
export const useCanvasPanel = () => useContext(CanvasPanelContext) ?? undefined;

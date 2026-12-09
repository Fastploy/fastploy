/** The App panel's narrowest width, and the canvas it always leaves showing beside it. */
export const PANEL_MIN = 420;
const CANVAS_KEPT = 240;
/** Until the person drags its edge, the panel takes 56% of the canvas, at most 640 px. */
const PANEL_RATIO = 0.56;
const PANEL_DEFAULT_MAX = 640;
/** The width the person last gave the panel, remembered in this browser. */
export const PANEL_WIDTH_COOKIE = "fp-panel-width";

/** The App panel's width on a canvas this wide: the width the person chose (0 for none) or the default, clamped. */
export function panelWidth(canvasWidth: number, chosen: number) {
    const width = chosen || Math.min(canvasWidth * PANEL_RATIO, PANEL_DEFAULT_MAX);
    return Math.round(Math.min(Math.max(width, PANEL_MIN), Math.max(PANEL_MIN, canvasWidth - CANVAS_KEPT)));
}

/** Screen pixels the open panel covers on the canvas's right; it only sits beside the canvas from md up. */
export function panelRightInset(panelOpen: boolean, canvasWidth: number, chosen = 0) {
    if (!panelOpen || canvasWidth < 768) return 0;
    return panelWidth(canvasWidth, chosen);
}

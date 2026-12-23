/** The App panel's narrowest width, and the canvas it always leaves showing beside it. */
export const PANEL_MIN = 420;
const CANVAS_KEPT = 80;
/** Until the person drags its edge, the panel is 680 px where there is room, else it leaves the canvas 400 px. */
const PANEL_DEFAULT = 680;
const PANEL_DEFAULT_MIN = 560;
const CANVAS_DEFAULT_KEPT = 400;
/** The panel floats 8 px inside the canvas's right edge. */
export const PANEL_INSET = 8;
/** The width the person last gave the panel, remembered in this browser. */
export const PANEL_WIDTH_COOKIE = "fp-panel-width";

/** The App panel's width on a canvas this wide: the width the person chose (0 for none) or the default, clamped. */
export function panelWidth(canvasWidth: number, chosen: number) {
    const width =
        chosen ||
        Math.min(
            PANEL_DEFAULT,
            Math.max(PANEL_DEFAULT_MIN, canvasWidth - CANVAS_DEFAULT_KEPT),
            canvasWidth - CANVAS_KEPT,
        );
    return Math.round(Math.min(Math.max(width, PANEL_MIN), Math.max(PANEL_MIN, canvasWidth - CANVAS_KEPT)));
}

/** Screen pixels the open panel covers on the canvas's right, with its inset; it only sits beside the canvas from md up. */
export function panelRightInset(panelOpen: boolean, canvasWidth: number, chosen = 0) {
    if (!panelOpen || canvasWidth < 768) return 0;
    return panelWidth(canvasWidth, chosen) + PANEL_INSET;
}

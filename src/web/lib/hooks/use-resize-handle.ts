import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";

/** One press of an arrow key, and one with Shift held. */
const STEP = 16;
const LONG_STEP = 48;

interface Resizable {
    width: number;
    min: number;
    max: number;
    /** The width a double-click puts back. */
    initial: number;
    /** The way the handle moves to make it wider. */
    growsToward: "left" | "right";
    /** The width that puts its edge under the pointer. */
    widthAt: (clientX: number) => number;
    /** Writes a width straight to the page while the handle is dragged. */
    draw: (width: number) => void;
    /** Keeps the width chosen. */
    commit: (width: number) => void;
    /** For what closes to a rail: dragging it narrower than `below`, or Enter, folds it. */
    fold?: { folded: boolean; below: number; setFolded: (folded: boolean) => void };
}

/**
 * The handle (`role="separator"`) between two parts of the page: drag it, move it with the arrow keys, Home and End, or
 * double-click it for its first width. Each move of a drag is only drawn, since a render of the whole page per move
 * would lag behind the pointer; the width is committed once, when the drag ends. A drag the browser cancels, as a
 * touch that turns into a scroll, puts the width back.
 */
export function useResizeHandle({ width, min, max, initial, growsToward, widthAt, draw, commit, fold }: Resizable) {
    const [resizing, setResizing] = useState(false);
    const drawn = useRef(width);
    const clamp = (next: number) => Math.round(Math.min(max, Math.max(min, next)));
    const choose = (next: number) => {
        const value = clamp(next);
        // React leaves the page as it is when the width it holds has not changed, so a drag's last one is drawn here.
        draw(value);
        commit(value);
    };
    const end = (keep: boolean) => {
        if (!resizing) return;
        setResizing(false);
        // A drag that ends folded keeps the width it had, for when it opens again.
        if (keep && !fold?.folded) choose(drawn.current);
        else draw(width);
    };
    /** Opens what is folded instead of moving its edge. */
    const unfold = () => {
        if (!fold?.folded) return false;
        fold.setFolded(false);
        return true;
    };
    const narrow = (step: number) => {
        if (fold && !fold.folded && width <= min) fold.setFolded(true);
        else choose(width - step);
    };
    const widen = (step: number) => unfold() || choose(width + step);
    const openAt = (next: number) => {
        unfold();
        choose(next);
    };
    const [left, right] = growsToward === "left" ? [widen, narrow] : [narrow, widen];
    const keys: Record<string, (step: number) => unknown> = {
        ArrowLeft: left,
        ArrowRight: right,
        Home: () => openAt(min),
        End: () => openAt(max),
        ...(fold && { Enter: () => fold.setFolded(!fold.folded) }),
    };
    const handleProps = {
        onPointerDown(event: PointerEvent<HTMLElement>) {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            drawn.current = width;
            setResizing(true);
        },
        onPointerMove(event: PointerEvent<HTMLElement>) {
            if (!resizing) return;
            const next = widthAt(event.clientX);
            if (fold && next < fold.below) {
                if (!fold.folded) fold.setFolded(true);
                return;
            }
            unfold();
            drawn.current = clamp(next);
            draw(drawn.current);
        },
        onPointerUp: () => end(true),
        onPointerCancel: () => end(false),
        onDoubleClick: () => openAt(initial),
        onKeyDown(event: KeyboardEvent<HTMLElement>) {
            const act = keys[event.key];
            if (!act) return;
            event.preventDefault();
            act(event.shiftKey ? LONG_STEP : STEP);
        },
    };
    return { resizing, handleProps };
}

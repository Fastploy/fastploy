import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { permissionsOf, usePermissions } from "@/web/lib/permissions/use-permissions";
import { toggleTheme } from "@/web/lib/theme";
import { letterShortcutsOn } from "./letter-shortcuts";
import { SHORTCUT_WINDOW_MS, shortcutHref } from "./registry";

/**
 * A dialog, sheet, menu or open list, such as a Select's: its keys are its own. One still fading out after it
 * closed (`data-state="closed"`) no longer counts.
 */
const OPEN_OVERLAY = [
    '[role="dialog"]:not([data-state="closed"])',
    '[role="alertdialog"]:not([data-state="closed"])',
    '[role="menu"]:not([data-state="closed"])',
    '[role="listbox"][data-state="open"]',
].join(", ");

/** Whether a dialog, menu or open list has the keys, so a page-wide key leaves them alone. */
export const overlayOpen = () => document.querySelector(OPEN_OVERLAY) !== null;

/** The palette itself, where ⌘K closes it again. */
const PALETTE = "[cmdk-root]";

/**
 * Keys typed into a field, a combobox such as a Select's trigger, or an editor such as a terminal belong to it and are
 * never shortcuts.
 */
function isTypingIn(target: EventTarget | null) {
    return (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
            ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
            target.getAttribute("role") === "combobox")
    );
}

/**
 * The letter a key press means: the character on a Latin layout, and the key's place on a US keyboard on any other,
 * so `G` `P` works on a Cyrillic or Greek layout too.
 */
function letterOf(event: Pick<KeyboardEvent, "key" | "code">): string | undefined {
    if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase();
    return /^Key[A-Z]$/.exec(event.code)?.[0].slice(3).toLowerCase();
}

const withModifier = (event: KeyboardEvent) => event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;

/** ⌘K or Ctrl+K, anywhere but a field other than the palette's own search. */
function togglesPalette(event: KeyboardEvent) {
    if (letterOf(event) !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
    return !isTypingIn(event.target) || (event.target as HTMLElement).closest(PALETTE) !== null;
}

/**
 * The letter of a plain key press that may be part of `G` then a letter: no modifier, not typed into a field, letter
 * shortcuts on, and no dialog, menu or list open.
 */
function shortcutLetter(event: KeyboardEvent): string | undefined {
    const letter = letterOf(event);
    if (!letter || withModifier(event) || isTypingIn(event.target)) return undefined;
    return letterShortcutsOn() && !overlayOpen() ? letter : undefined;
}

/** ⇧T, which switches the theme: a letter shortcut too, so it obeys the same setting and never fires in a field. */
function switchesTheme(event: KeyboardEvent) {
    if (letterOf(event) !== "t" || !event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
    return !isTypingIn(event.target) && letterShortcutsOn() && !overlayOpen();
}

/** ?, which opens the palette, where every shortcut stands beside its command; a letter shortcut's rules apply. */
function opensShortcuts(event: KeyboardEvent) {
    if (event.key !== "?" || event.metaKey || event.ctrlKey || event.altKey) return false;
    return !isTypingIn(event.target) && letterShortcutsOn() && !overlayOpen();
}

/** ⌘B or Ctrl+B, outside a field (where it is the editor's own, or the caret's on a Mac) and any open overlay. */
export function togglesSidebar(event: KeyboardEvent) {
    if (letterOf(event) !== "b" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
    return !event.repeat && !isTypingIn(event.target) && !overlayOpen();
}

/** [ folds the sidebar to its rail and back, under the same rules as ⇧T. */
export function foldsSidebar(event: KeyboardEvent) {
    // Some layouts type [ with Option or AltGr, so only ⌘ and Ctrl rule it out.
    if (event.key !== "[" || event.repeat || event.metaKey || event.ctrlKey) return false;
    return !isTypingIn(event.target) && letterShortcutsOn() && !overlayOpen();
}

/**
 * The palette's keys anywhere in the dashboard: ⌘K (Ctrl+K) opens and closes it, and `G` then a letter opens a
 * destination the person may open, such as `G` `P` for Projects, unless they turned letter shortcuts off under
 * Account. ⇧T switches between the dark and light theme and ? opens the palette under the same setting. None fires while typing in a field, a held key never repeats them, and `G` does nothing while another
 * dialog, menu or list is open.
 */
export function usePaletteShortcuts(togglePalette: () => void) {
    const navigate = useNavigate();
    const { me } = usePermissions();
    const pressedG = useRef<number | undefined>(undefined);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.repeat || event.defaultPrevented) return;
            if (togglesPalette(event)) {
                event.preventDefault();
                togglePalette();
                return;
            }
            if (opensShortcuts(event)) {
                event.preventDefault();
                pressedG.current = undefined;
                togglePalette();
                return;
            }
            if (switchesTheme(event)) {
                event.preventDefault();
                pressedG.current = undefined;
                toggleTheme();
                return;
            }
            const since = pressedG.current === undefined ? Number.POSITIVE_INFINITY : Date.now() - pressedG.current;
            pressedG.current = undefined;
            const letter = shortcutLetter(event);
            if (letter && since > SHORTCUT_WINDOW_MS) {
                if (letter === "g") pressedG.current = Date.now();
                return;
            }
            const href = letter && me ? shortcutHref(letter, permissionsOf(me)) : undefined;
            if (!href) return;
            event.preventDefault();
            CatchUtils.detach(navigate({ href }), "Opening a shortcut destination");
        };
        document.addEventListener("keydown", onKeyDown);
        return () => document.removeEventListener("keydown", onKeyDown);
    }, [togglePalette, navigate, me]);
}

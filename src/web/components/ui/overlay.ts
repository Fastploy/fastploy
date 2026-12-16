/** Behind a dialog: the design's scrim with its blur. */
export const SCRIM_CLASS = "scrim fixed inset-0 z-dialog";

/** Behind a drawer: a lighter scrim and no blur, so the list it is about stays readable beside it. */
export const DRAWER_SCRIM_CLASS = "scrim light fixed inset-0 z-dialog";

/**
 * Where focus lands when a dialog or sheet opens: on the panel itself, not its first control.
 * Radix otherwise focuses the first field or the close button, and a text field always shows its
 * focus ring, so the dialog opened with something looking selected that nobody chose. Keyboard
 * users still start inside the panel and Tab to the first control. Mark a control with
 * `data-autofocus` when it should take focus on open (a search box, a single name field).
 */
export function focusPanelOnOpen(event: Event, handler?: (event: Event) => void) {
    handler?.(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    const panel = event.currentTarget as HTMLElement | null;
    const preferred = panel?.querySelector<HTMLElement>("[data-autofocus]");
    (preferred ?? panel)?.focus({ preventScroll: true });
}

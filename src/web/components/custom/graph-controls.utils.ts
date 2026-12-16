/** A key pressed on the page, not typed into a field or a dialog. */
export const isCanvasKey = (event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    return (
        !event.defaultPrevented &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !target?.closest("input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu']")
    );
};

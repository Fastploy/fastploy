/** A key pressed on the page, not typed into a field, a dialog, a menu or a select's typeahead. */
export const isCanvasKey = (event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    return (
        !event.defaultPrevented &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !target?.closest(
            "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='dialog'], [role='menu'], [role='listbox'], [role='combobox']",
        )
    );
};

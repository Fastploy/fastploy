import { useConfirmDialog } from "@/web/lib/states/zustand.states";

/** Marks the bar a settings group shows while it has changes, so leaving can ask first. */
export const UNSAVED_ATTRIBUTE = "data-unsaved-changes";

export function hasUnsavedChanges() {
    return document.querySelector(`[${UNSAVED_ATTRIBUTE}]`) !== null;
}

/**
 * Asks before leaving a page or panel whose settings have unsaved changes. True when nothing is unsaved or
 * the person chose to discard.
 */
export async function confirmDiscardUnsavedChanges() {
    if (!hasUnsavedChanges()) return true;
    return useConfirmDialog.getState().openConfirmDialog({
        title: "Discard unsaved changes?",
        description: "Your changes here are not saved yet.",
        okButton: "Discard",
        cancelButton: "Keep editing",
    });
}

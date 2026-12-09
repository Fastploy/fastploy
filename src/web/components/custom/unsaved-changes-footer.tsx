import type { ReactNode } from "react";
import { Button } from "@/web/components/ui/button";
import { CardFooter } from "@/web/components/ui/card";
import { SubmitButton } from "./submit-button";

/**
 * The save affordance for a settings card. It stays hidden until the form differs from what is
 * stored, so a page of settings at rest shows no Save buttons at all — and a Save that is
 * visible always has something to save.
 */
export function UnsavedChangesFooter({
    dirty,
    onDiscard,
    error,
    children,
}: {
    dirty: boolean;
    onDiscard: () => void;
    /** The last save's server error, shown beside the actions. */
    error?: string;
    /** Replaces the default submit button, for cards that save without a form. */
    children?: ReactNode;
}) {
    if (!dirty) return null;
    return (
        <CardFooter className="gap-2 border-t pt-4 animate-in fade-in-0 duration-fast">
            <span className="mr-auto text-copy-13 text-muted-foreground">
                {error ? <span className="text-danger">{error}</span> : "Unsaved changes"}
            </span>
            <Button type="button" variant="ghost" onClick={onDiscard}>
                Discard
            </Button>
            {children ?? <SubmitButton>Save changes</SubmitButton>}
        </CardFooter>
    );
}

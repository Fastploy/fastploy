import type { ReactNode } from "react";
import { Button } from "../ui/button";
import { DialogFooter } from "../ui/dialog";
import { SubmitButton } from "./submit-button";

export function DialogFormFooter({
    onCancel,
    submitLabel = "Save",
}: {
    onCancel: () => void;
    submitLabel?: ReactNode;
}) {
    return (
        <DialogFooter>
            <Button type="button" variant="outline" onClick={onCancel}>
                Cancel
            </Button>
            <SubmitButton>{submitLabel}</SubmitButton>
        </DialogFooter>
    );
}

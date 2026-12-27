import type { ReactNode } from "react";
import { Button } from "../ui/button";
import { DialogFooter } from "../ui/dialog";
import { SubmitButton } from "./submit-button";

export function DialogFormFooter({
    onCancel,
    submitLabel = "Save",
    disabled,
}: {
    onCancel: () => void;
    submitLabel?: ReactNode;
    disabled?: boolean;
}) {
    return (
        <DialogFooter>
            <Button type="button" variant="outline" onClick={onCancel}>
                Cancel
            </Button>
            <SubmitButton disabled={disabled}>{submitLabel}</SubmitButton>
        </DialogFooter>
    );
}

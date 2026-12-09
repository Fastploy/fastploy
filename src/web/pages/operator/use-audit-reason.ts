import type { OperatorChange } from "@/shared/model/operator-change.model";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { useOperatorStepUp } from "./use-operator-step-up";

interface AuditedDialog {
    title: string;
    description?: string;
    okButton: string;
    cancelButton?: string;
    destructive?: boolean;
}

/**
 * Every console change asks the same way: a reason for the audit log (8 characters or more), then the
 * operator's 2FA code. Resolves to the reason, or undefined when either step is cancelled or fails.
 */
export function useAuditReason() {
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const requestStepUp = useOperatorStepUp();
    return async (dialog: AuditedDialog, change: OperatorChange) => {
        const reason = await openInputDialog({
            ...dialog,
            description: dialog.description ?? "",
            fieldName: "Reason for the audit log",
            placeholder: "At least 8 characters",
            pattern: "[\\s\\S]{8,}",
        });
        if (!reason) return;
        return (await requestStepUp(change)) ? reason : undefined;
    };
}

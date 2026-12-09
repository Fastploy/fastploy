import type React from "react";
import { useMemo } from "react";
import { Dialog, DialogContent } from "@/web/components/ui/dialog";
import { DialogContext } from "@/web/lib/states/dialog-context";
import { useDialog } from "@/web/lib/states/zustand.states";

export function GenericDialog() {
    const { isDialogOpen, content, size, closeDialog } = useDialog();
    const dialogContext = useMemo(() => ({ closeDialog }), [closeDialog]);

    if (!content) {
        return null;
    }

    const { width, maxWidth, maxHeight } = size ?? {};
    const dialogStyle: React.CSSProperties = { width, maxWidth: maxWidth || width || "555px", maxHeight };

    return (
        <Dialog open={isDialogOpen} onOpenChange={() => closeDialog()}>
            <DialogContent className="h-auto" style={dialogStyle}>
                <DialogContext.Provider value={dialogContext}>{content}</DialogContext.Provider>
            </DialogContent>
        </Dialog>
    );
}

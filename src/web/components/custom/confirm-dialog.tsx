import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { confirmButtonVariant } from "./confirm-dialog.utils";

export function ConfirmDialog() {
    const { isDialogOpen, data, closeDialog } = useConfirmDialog();
    if (!data || data.input) {
        return null;
    }

    return (
        <Dialog open={isDialogOpen} onOpenChange={closeDialog}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>{data.title}</DialogTitle>
                    <DialogDescription>{data.description}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <Button variant="outline" onClick={() => closeDialog(false)}>
                        {data.cancelButton ?? "Cancel"}
                    </Button>
                    {data.okButton !== "" && (
                        <Button variant={confirmButtonVariant(data)} onClick={() => closeDialog(true)}>
                            {data.okButton ?? "OK"}
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

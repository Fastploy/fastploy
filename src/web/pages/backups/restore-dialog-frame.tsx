import type { ReactNode } from "react";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";

/**
 * A database restore's dialog: what it replaces, the choices it needs, and the button that starts it, worded and
 * coloured for what it replaces when `replaces` names it.
 */
export function RestoreDialogFrame({
    open,
    title,
    description,
    canRestore,
    onClose,
    onRestore,
    replaces,
    children,
}: {
    open: boolean;
    title: string;
    description: string;
    canRestore: boolean;
    onClose: () => void;
    onRestore: () => void;
    replaces?: boolean;
    children?: ReactNode;
}) {
    return (
        <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-4">{children}</DialogBody>
                <DialogFooter>
                    <Button variant="secondary" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button variant={replaces ? "destructive" : "default"} disabled={!canRestore} onClick={onRestore}>
                        {replaces ? "Replace data" : "Restore database"}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

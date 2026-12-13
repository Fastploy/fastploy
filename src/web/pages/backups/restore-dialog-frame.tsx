import type { ReactNode } from "react";
import { Button } from "@/web/components/ui/button";
import { Checkbox } from "@/web/components/ui/checkbox";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Label } from "@/web/components/ui/label";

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

/** Replacing a database's data is never the default, and takes a second, explicit yes. */
export function ReplaceConfirmation({
    name,
    confirmed,
    onConfirmedChange,
}: {
    name: string;
    confirmed: boolean;
    onConfirmedChange: (confirmed: boolean) => void;
}) {
    return (
        <div className="flex items-start gap-3 rounded-lg border border-destructive/50 p-4">
            <Checkbox
                id="restore-replace-confirm"
                checked={confirmed}
                onCheckedChange={(state) => onConfirmedChange(state === true)}
            />
            <Label htmlFor="restore-replace-confirm" className="text-danger">
                Replace all data in {name} with this Backup
            </Label>
        </div>
    );
}

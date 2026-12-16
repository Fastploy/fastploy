import type { ReactNode } from "react";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { ProductIcon } from "@/web/components/custom/product-icons";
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
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { backupSize } from "./backup-view.utils";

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
    backup,
    children,
}: {
    open: boolean;
    title: string;
    description: string;
    canRestore: boolean;
    onClose: () => void;
    onRestore: () => void;
    replaces?: boolean;
    /** The Backup it restores, named above the choices. */
    backup?: { policy: BackupPolicyRow; artifactId: string };
    children?: ReactNode;
}) {
    return (
        <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-4">
                    {backup && <BackupFact {...backup} />}
                    {children}
                </DialogBody>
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

/** Which Backup this is: when it was taken, and its size once known. */
function BackupFact({ policy, artifactId }: { policy: BackupPolicyRow; artifactId: string }) {
    const { formatDateTime } = useDateFormat();
    const run = policy.runs.find((item) => item.artifact?.id === artifactId);
    if (!run) return null;
    const size = backupSize(run.artifact?.sizeBytes);
    return (
        <p className="flex items-center gap-2 text-copy-13 text-muted-foreground">
            <ProductIcon.backup aria-hidden="true" className="size-3.5 shrink-0" />
            <span>
                Backup {formatDateTime(run.createdAt)}
                {size && ` · ${size}`}
            </span>
        </p>
    );
}

import { useState } from "react";
import { Label } from "@/web/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { RestoreDialogFrame } from "./restore-dialog-frame";
import type { DatabaseRestoreTarget } from "./use-backup-actions";

/** A database a Backup can restore into: the same database type, in any Project, Environment or Compute. */
export type RestoreDatabase = { id: string; name: string; place: string; engine: string };

/**
 * A logical Backup restores into its own database or any other of the same type, such as a new one after its
 * database was deleted or its Compute lost.
 */
export function DatabaseRestoreDialog({
    target,
    databases,
    busy,
    onClose,
    onRestore,
}: {
    target?: DatabaseRestoreTarget;
    databases: RestoreDatabase[];
    busy: boolean;
    onClose: () => void;
    onRestore: (target: DatabaseRestoreTarget, appId: string) => void;
}) {
    const [picked, setPicked] = useState<string>();
    const choices = databases.filter(({ engine }) => engine === target?.policy.databaseEngine);
    const appId = picked ?? choices.find(({ id }) => id === target?.policy.appId)?.id;
    const close = () => {
        setPicked(undefined);
        onClose();
    };
    return (
        <RestoreDialogFrame
            open={Boolean(target)}
            title="Restore database"
            description="This replaces the database's data. Fastploy saves a copy first, so you can undo it."
            canRestore={!busy && Boolean(appId)}
            onClose={close}
            onRestore={() => {
                if (!target || !appId) return;
                setPicked(undefined);
                onRestore(target, appId);
            }}
        >
            <div className="space-y-2">
                <Label htmlFor="restore-into">Restore into</Label>
                {choices.length === 0 ? (
                    <p className="text-copy-13 text-muted-foreground">
                        No database of this type to restore into. Create one first.
                    </p>
                ) : (
                    <Select value={appId} onValueChange={setPicked}>
                        <SelectTrigger id="restore-into">
                            <SelectValue placeholder="Choose a database" />
                        </SelectTrigger>
                        <SelectContent>
                            {choices.map((database) => (
                                <SelectItem key={database.id} value={database.id}>
                                    {database.name}
                                    <span className="text-muted-foreground"> · {database.place}</span>
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                )}
            </div>
        </RestoreDialogFrame>
    );
}

import { useState } from "react";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { RestoreDialogFrame } from "./restore-dialog-frame";
import type { PhysicalRestoreMode, PhysicalRestoreTarget } from "./use-backup-actions";

/** PostgreSQL can come back to a Backup, to the latest data it backed up, or to a moment in between. */
export function PhysicalRestoreDialog({
    target,
    busy,
    onClose,
    onRestore,
}: {
    target?: PhysicalRestoreTarget;
    busy: boolean;
    onClose: () => void;
    onRestore: (target: PhysicalRestoreTarget, mode: PhysicalRestoreMode, targetTime?: string) => void;
}) {
    const [mode, setMode] = useState<PhysicalRestoreMode>("RECOVERY_POINT");
    const [targetTime, setTargetTime] = useState("");
    const close = () => {
        setMode("RECOVERY_POINT");
        setTargetTime("");
        onClose();
    };
    return (
        <RestoreDialogFrame
            open={Boolean(target)}
            title="Restore database"
            description="This replaces the database's data. Fastploy saves a copy first, so you can undo it."
            canRestore={!busy && !(mode === "POINT_IN_TIME" && !targetTime)}
            onClose={close}
            onRestore={() =>
                target && onRestore(target, mode, targetTime ? new Date(targetTime).toISOString() : undefined)
            }
        >
            <div className="space-y-2">
                <Label htmlFor="postgres-recovery-target">Restore to</Label>
                <Select value={mode} onValueChange={(value) => setMode(value as PhysicalRestoreMode)}>
                    <SelectTrigger id="postgres-recovery-target">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="RECOVERY_POINT">This Backup</SelectItem>
                        <SelectItem value="LATEST">Latest backed-up data</SelectItem>
                        <SelectItem value="POINT_IN_TIME">A specific time</SelectItem>
                    </SelectContent>
                </Select>
            </div>
            {mode === "POINT_IN_TIME" && (
                <div className="space-y-2">
                    <Label htmlFor="postgres-recovery-time">Time</Label>
                    <Input
                        id="postgres-recovery-time"
                        type="datetime-local"
                        step={1}
                        value={targetTime}
                        onChange={(event) => setTargetTime(event.target.value)}
                    />
                    <p className="text-copy-13 text-muted-foreground">Uses your local time.</p>
                </div>
            )}
        </RestoreDialogFrame>
    );
}

import { useState } from "react";
import { MomentField, usePickedMoment } from "@/web/components/custom/moment-field";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { replacesDescription } from "./backup-view.utils";
import { ReplaceConfirmation, RestoreDialogFrame } from "./restore-dialog-frame";
import type { PhysicalRestoreMode, PhysicalRestoreTarget } from "./use-backup-actions";

const RESTORE_MODES: { value: PhysicalRestoreMode; label: string }[] = [
    { value: "RECOVERY_POINT", label: "This Backup" },
    { value: "LATEST", label: "Latest backed-up data" },
    { value: "POINT_IN_TIME", label: "A specific time" },
];

/**
 * PostgreSQL can come back to a Backup, to the latest data it backed up, or to a moment in between. Each of them
 * replaces the database's own data, so the person confirms that for this Backup first.
 */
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
    const { formatDateTime } = useDateFormat();
    const restorableUpTo = target?.policy.restorableUpTo;
    const blocked = target?.latestBlockedReason;
    const modeDetail = (value: PhysicalRestoreMode) => {
        if (value === "RECOVERY_POINT") return "The data as this Backup holds it";
        if (value === "LATEST")
            return blocked
                ? "Not available now"
                : restorableUpTo
                  ? `Restorable up to ${formatDateTime(restorableUpTo)}`
                  : "The newest data its Backups hold";
        // While the latest data can't be restored, neither can a time past what the archived changes reach.
        return blocked
            ? "A time after this Backup that its archived changes reach"
            : "Any second from this Backup to the latest backed-up data";
    };
    const [mode, setMode] = useState<PhysicalRestoreMode>("RECOVERY_POINT");
    const picked = usePickedMoment();
    const { moment } = picked;
    const [confirmedFor, setConfirmedFor] = useState<string>();
    const confirmed = target !== undefined && confirmedFor === target.artifactId;
    const name = target?.policy.appName ?? "";
    return (
        <RestoreDialogFrame
            open={Boolean(target)}
            title="Restore database"
            description={replacesDescription(name, "POSTGRES_PHYSICAL")}
            canRestore={!busy && confirmed && !(mode === "POINT_IN_TIME" && !moment)}
            replaces
            backup={target}
            onClose={onClose}
            onRestore={() => target && onRestore(target, mode, mode === "POINT_IN_TIME" ? moment : undefined)}
        >
            <fieldset className="space-y-2">
                <legend className="mb-2 text-label-14">Restore to</legend>
                <div className="overflow-hidden rounded-lg border">
                    {RESTORE_MODES.map(({ value, label }) => {
                        const blocked = value === "LATEST" ? target?.latestBlockedReason : undefined;
                        return (
                            <label
                                key={value}
                                className="choice border-b p-3 last:border-b-0 has-checked:bg-muted has-disabled:cursor-not-allowed"
                            >
                                <input
                                    type="radio"
                                    className="radio"
                                    name="postgres-recovery-target"
                                    value={value}
                                    checked={mode === value}
                                    disabled={Boolean(blocked)}
                                    onChange={() => setMode(value)}
                                />
                                <span className="space-y-1">
                                    <span className="block text-copy-13">{label}</span>
                                    <span className="block text-copy-13 text-muted-foreground">
                                        {modeDetail(value)}
                                    </span>
                                </span>
                            </label>
                        );
                    })}
                </div>
                {target?.latestBlockedReason && (
                    <p className="text-copy-13 text-muted-foreground">
                        {target.latestBlockedReason} Choose a specific time, or restore from a newer Backup.
                    </p>
                )}
            </fieldset>
            {mode === "POINT_IN_TIME" && (
                <MomentField
                    id="postgres-recovery-time"
                    picked={picked}
                    words={(at) => `Restores to ${at}.`}
                    step={1}
                />
            )}
            <ReplaceConfirmation
                name={name}
                confirmed={confirmed}
                onConfirmedChange={(yes) => setConfirmedFor(yes ? target?.artifactId : undefined)}
            />
        </RestoreDialogFrame>
    );
}

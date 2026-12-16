import { useState } from "react";
import { wallClockInstants } from "@/shared/format/date";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { replacesDescription } from "./backup-view.utils";
import { ReplaceConfirmation, RestoreDialogFrame } from "./restore-dialog-frame";
import type { PhysicalRestoreMode, PhysicalRestoreTarget } from "./use-backup-actions";

const RESTORE_MODES: { value: PhysicalRestoreMode; label: string }[] = [
    { value: "RECOVERY_POINT", label: "This Backup" },
    { value: "LATEST", label: "Latest backed-up data" },
    { value: "POINT_IN_TIME", label: "A specific time" },
];

/** What the input holds, and which of its two moments is meant when the clocks repeat that hour. */
type PickedTime = { wall: string; moment?: string };

const NO_TIME: PickedTime = { wall: "" };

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
    const { timeZone, formatDateTime } = useDateFormat();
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
    const [time, setTime] = useState(NO_TIME);
    const moments = wallClockInstants(time.wall, timeZone).map((at) => at.toISOString());
    const moment = moments.length > 1 ? time.moment : moments[0];
    const [confirmedFor, setConfirmedFor] = useState<string>();
    const confirmed = target !== undefined && confirmedFor === target.artifactId;
    const name = target?.policy.appName ?? "";
    return (
        <RestoreDialogFrame
            open={Boolean(target)}
            title="Restore database"
            description={replacesDescription(name)}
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
                <div className="space-y-2">
                    <Label htmlFor="postgres-recovery-time">Time</Label>
                    <Input
                        id="postgres-recovery-time"
                        type="datetime-local"
                        step={1}
                        value={time.wall}
                        onChange={(event) => setTime({ wall: event.target.value })}
                    />
                    {moments.length > 1 && (
                        <RepeatedHour
                            moments={moments}
                            moment={moment}
                            onChoose={(chosen) => setTime({ ...time, moment: chosen })}
                        />
                    )}
                    <TimeNote skipped={Boolean(time.wall) && moments.length === 0} moment={moment} />
                </div>
            )}
            <ReplaceConfirmation
                name={name}
                confirmed={confirmed}
                onConfirmedChange={(yes) => setConfirmedFor(yes ? target?.artifactId : undefined)}
            />
        </RestoreDialogFrame>
    );
}

/** Only the person knows which one they mean, and the other is an hour of writes away. */
function RepeatedHour({
    moments,
    moment,
    onChoose,
}: {
    moments: string[];
    moment?: string;
    onChoose: (moment: string) => void;
}) {
    const { formatTime } = useDateFormat();
    return (
        <>
            <p className="text-copy-13">The clocks went back, so this time came twice. Choose one.</p>
            <SegmentedControl aria-label="Which of the two" value={moment ?? ""} onValueChange={onChoose}>
                {moments.map((at) => (
                    <SegmentedControlItem key={at} value={at}>
                        {formatTime(at)}
                    </SegmentedControlItem>
                ))}
            </SegmentedControl>
        </>
    );
}

function TimeNote({ skipped, moment }: { skipped: boolean; moment?: string }) {
    const { timeZone, formatDateTime } = useDateFormat();
    if (skipped)
        return (
            <p role="alert" className="text-copy-13 text-danger">
                The clocks skipped this time. Choose another.
            </p>
        );
    return (
        <p className="text-copy-13 text-muted-foreground">
            {moment ? `Restores to ${formatDateTime(moment, true)}.` : `Times are in ${timeZone}.`}
        </p>
    );
}

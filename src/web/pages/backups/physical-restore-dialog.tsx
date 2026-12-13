import { useState } from "react";
import { wallClockInstants } from "@/shared/format/date";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { replacesDescription } from "./backup-view.utils";
import { ReplaceConfirmation, RestoreDialogFrame } from "./restore-dialog-frame";
import type { PhysicalRestoreMode, PhysicalRestoreTarget } from "./use-backup-actions";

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
    const { timeZone } = useDateFormat();
    const [mode, setMode] = useState<PhysicalRestoreMode>("RECOVERY_POINT");
    const [time, setTime] = useState(NO_TIME);
    const moments = wallClockInstants(time.wall, timeZone).map((at) => at.toISOString());
    const moment = moments.length > 1 ? time.moment : moments[0];
    const [confirmedFor, setConfirmedFor] = useState<string>();
    const confirmed = target !== undefined && confirmedFor === target.artifactId;
    const name = target?.policy.appName ?? "";
    const close = () => {
        setMode("RECOVERY_POINT");
        setTime(NO_TIME);
        setConfirmedFor(undefined);
        onClose();
    };
    return (
        <RestoreDialogFrame
            open={Boolean(target)}
            title="Restore database"
            description={replacesDescription(name)}
            canRestore={!busy && confirmed && !(mode === "POINT_IN_TIME" && !moment)}
            replaces
            onClose={close}
            onRestore={() => target && onRestore(target, mode, mode === "POINT_IN_TIME" ? moment : undefined)}
        >
            <div className="space-y-2">
                <Label htmlFor="postgres-recovery-target">Restore to</Label>
                <Select value={mode} onValueChange={(value) => setMode(value as PhysicalRestoreMode)}>
                    <SelectTrigger id="postgres-recovery-target">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="RECOVERY_POINT">This Backup</SelectItem>
                        <SelectItem value="LATEST" disabled={Boolean(target?.latestBlockedReason)}>
                            Latest backed-up data
                        </SelectItem>
                        <SelectItem value="POINT_IN_TIME">A specific time</SelectItem>
                    </SelectContent>
                </Select>
                {target?.latestBlockedReason && (
                    <p className="text-copy-13 text-muted-foreground">
                        {target.latestBlockedReason} Choose a specific time, or restore from a newer Backup.
                    </p>
                )}
            </div>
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

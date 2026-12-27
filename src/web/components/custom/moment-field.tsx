import { useState } from "react";
import { wallClockInstants } from "@/shared/format/date";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";

/** What the input holds, and which of its two moments is meant when the clocks repeat that hour. */
type PickedTime = { wall: string; moment?: string };

/** A moment a person picks by the clock of their time zone; `moment` is undefined until the input names one. */
export function usePickedMoment() {
    const { timeZone } = useDateFormat();
    const [time, setTime] = useState<PickedTime>({ wall: "" });
    const moments = wallClockInstants(time.wall, timeZone).map((at) => at.toISOString());
    return { time, setTime, moments, moment: moments.length > 1 ? time.moment : moments[0] };
}

export function MomentField({
    id,
    picked: { time, setTime, moments, moment },
    words,
    step,
}: {
    id: string;
    picked: ReturnType<typeof usePickedMoment>;
    /** What happens at the moment, which is given as it reads in the person's time zone. */
    words: (at: string) => string;
    /** The input's precision in seconds. */
    step: number;
}) {
    return (
        <div className="space-y-2">
            <Label htmlFor={id}>Time</Label>
            <Input
                id={id}
                type="datetime-local"
                step={step}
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
            <TimeNote skipped={Boolean(time.wall) && moments.length === 0} moment={moment} words={words} />
        </div>
    );
}

/** Only the person knows which one they mean, and the other is an hour away. */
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

function TimeNote({ skipped, moment, words }: { skipped: boolean; moment?: string; words: (at: string) => string }) {
    const { timeZone, formatDateTime } = useDateFormat();
    if (skipped)
        return (
            <p role="alert" className="text-copy-13 text-danger">
                The clocks skipped this time. Choose another.
            </p>
        );
    return (
        <p className="text-copy-13 text-muted-foreground">
            {moment ? words(formatDateTime(moment, true)) : `Times are in ${timeZone}.`}
        </p>
    );
}

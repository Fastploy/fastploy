import { HelpHint } from "@/web/components/ui/help-hint";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { useTimeZoneSetting } from "@/web/lib/hooks/use-date-format";
import type { TimeZoneChoice } from "@/web/lib/utils/browser-prefs.utils";
import { SetRow } from "../settings-parts";

/** Which zone times show in across Fastploy: the browser's own, or UTC. This browser remembers it. */
export default function TimeZoneRow() {
    const { choice, localZone, choose } = useTimeZoneSetting();
    return (
        <SetRow
            label={
                <>
                    Time zone
                    <HelpHint label="About the time zone">
                        Alert details and emails are written once for everyone, so their times stay in UTC. This browser
                        remembers the choice.
                    </HelpHint>
                </>
            }
            hint={localZone ? `This browser is in ${localZone}` : "Times in logs, charts and tables"}
        >
            <SegmentedControl
                aria-label="Time zone"
                value={choice}
                onValueChange={(value) => choose(value as TimeZoneChoice)}
            >
                <SegmentedControlItem value="local">Your time zone</SegmentedControlItem>
                <SegmentedControlItem value="utc">UTC</SegmentedControlItem>
            </SegmentedControl>
        </SetRow>
    );
}

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { useTimeZoneSetting } from "@/web/lib/hooks/use-date-format";
import type { TimeZoneChoice } from "@/web/lib/utils/browser-prefs.utils";

/** Which zone times show in across Fastploy: the browser's own, or UTC. This browser remembers it. */
export default function TimeZoneCard() {
    const { choice, localZone, choose } = useTimeZoneSetting();
    return (
        <Card>
            <CardHeader>
                <CardTitle>Time zone</CardTitle>
                <CardDescription>
                    Times in logs, charts, Deployments, Backups and tables show in this zone, labeled with it. This
                    browser remembers the choice.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
                <SegmentedControl
                    aria-label="Time zone"
                    value={choice}
                    onValueChange={(value) => choose(value as TimeZoneChoice)}
                >
                    <SegmentedControlItem value="local">Your time zone</SegmentedControlItem>
                    <SegmentedControlItem value="utc">UTC</SegmentedControlItem>
                </SegmentedControl>
                <p className="text-copy-13 text-muted-foreground">
                    {localZone && `This browser is in ${localZone}. `}Alert details and emails are written once for
                    everyone, so their times stay in UTC.
                </p>
            </CardContent>
        </Card>
    );
}

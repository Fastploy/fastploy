import { RelativeTime } from "@/web/components/custom/relative-time";
import { describeLastRun, type LastRunTone } from "./backup-view.utils";

const RUN_TONE_CLASSES: Record<LastRunTone, string> = {
    danger: "text-danger",
    info: "text-info",
    default: "text-foreground",
};

/**
 * How a Backup schedule's latest Backup went and when the next one runs, on the Backups page and in the App alike. The
 * two wrap onto their own lines on a narrow screen.
 */
export function ScheduleRuns({
    id,
    lastRun,
    nextRunAt,
}: {
    id?: string;
    lastRun: Parameters<typeof describeLastRun>[0];
    /** None while the schedule is paused or deleted. */
    nextRunAt?: string | Date | null;
}) {
    const latest = describeLastRun(lastRun);
    return (
        <span id={id} className="flex flex-wrap gap-x-3 gap-y-1 text-copy-13 text-muted-foreground">
            <span>
                Last run:{" "}
                {latest ? (
                    <>
                        <span className={RUN_TONE_CLASSES[latest.tone]}>{latest.label}</span>
                        {latest.at && (
                            <>
                                {" "}
                                <RelativeTime at={latest.at} />
                            </>
                        )}
                    </>
                ) : (
                    "Not run yet"
                )}
            </span>
            {nextRunAt && (
                <span>
                    Next run: <RelativeTime at={nextRunAt} />
                </span>
            )}
        </span>
    );
}

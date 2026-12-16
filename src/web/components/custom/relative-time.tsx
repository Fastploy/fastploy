import { formatAge, formatRelativeTime } from "@/shared/format/date";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useNow } from "@/web/lib/hooks/use-now";

/**
 * When something happened, in the one form the customer's lists share: "3 minutes ago", or "3m" in a dense row, with
 * the full date and time in the person's chosen time zone on hover. It reads the clock again as time passes. Nothing
 * for a date that is not one.
 */
export function RelativeTime({
    at,
    short = false,
    lead,
    className,
}: {
    at: Date | string | number;
    /** The short age ("now", "12m", "3h") a dense list shows beside each row. */
    short?: boolean;
    /** Words before a short age, which then reads as a phrase: "Last deploy 12m ago", "Last deploy just now". */
    lead?: string;
    className?: string;
}) {
    const { formatDateTime } = useDateFormat();
    useNow();
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return null;
    return (
        <time dateTime={date.toISOString()} title={formatDateTime(date)} className={className}>
            {relativeText(date, short, lead)}
        </time>
    );
}

function relativeText(date: Date, short: boolean, lead: string | undefined) {
    if (!lead) return short ? formatAge(date) : formatRelativeTime(date);
    const age = formatAge(date);
    return age === "now" ? `${lead} just now` : `${lead} ${age} ago`;
}

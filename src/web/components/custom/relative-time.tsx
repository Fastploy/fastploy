import { formatAge, formatRelativeTime } from "@/shared/format/date";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";

/**
 * When something happened, in the one form the customer's lists share: "3 minutes ago", or "3m" in a dense row, with
 * the full date and time in the person's chosen time zone on hover. Nothing for a date that is not one.
 */
export function RelativeTime({
    at,
    short = false,
    className,
}: {
    at: Date | string | number;
    /** The short age ("now", "12m", "3h") a dense list shows beside each row. */
    short?: boolean;
    className?: string;
}) {
    const { formatDateTime } = useDateFormat();
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return null;
    return (
        <time dateTime={date.toISOString()} title={formatDateTime(date)} className={className}>
            {short ? formatAge(date) : formatRelativeTime(date)}
        </time>
    );
}

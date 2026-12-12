import { formatRelativeTime } from "@/shared/format/date";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";

/**
 * When something happened, in the one form the customer's lists share: "3 minutes ago", with the full date and time in
 * the person's chosen time zone on hover. Nothing for a date that is not one.
 */
export function RelativeTime({ at, className }: { at: Date | string | number; className?: string }) {
    const { formatDateTime } = useDateFormat();
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return null;
    return (
        <time dateTime={date.toISOString()} title={formatDateTime(date)} className={className}>
            {formatRelativeTime(date)}
        </time>
    );
}

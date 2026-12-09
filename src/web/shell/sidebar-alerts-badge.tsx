import { cn } from "@/web/lib/utils/utils";

/** The count beside Alerts; nothing when all are read. */
export function UnreadAlertsBadge({ count, compact }: { count: number; compact?: boolean }) {
    if (count === 0) return null;
    const label = count > 99 ? "99+" : String(count);
    return (
        <span
            className={cn(
                "inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 font-mono text-label-12 tabular-nums text-destructive-foreground",
                compact ? "absolute -top-0.5 -right-0.5 h-3.5 min-w-3.5 px-1" : "ml-auto",
            )}
        >
            {label}
            <span className="sr-only">{` unread ${count === 1 ? "Alert" : "Alerts"}`}</span>
        </span>
    );
}

/** The count beside Alerts, and the dot that stands for it on the rail; nothing when all are read. */
export function UnreadAlertsBadge({ count }: { count: number }) {
    if (count === 0) return null;
    return (
        <>
            <span className="count-badge">
                {count > 99 ? "99+" : count}
                <span className="sr-only">{` unread ${count === 1 ? "Alert" : "Alerts"}`}</span>
            </span>
            <span className="rail-dot" aria-hidden />
        </>
    );
}

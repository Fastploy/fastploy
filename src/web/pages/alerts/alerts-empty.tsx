import { IconBellRingingFilled } from "@tabler/icons-react";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";

/** Nothing open: a quiet rack under a moon (the design's own drawing), and where to look instead. */
export function AlertsEmpty({
    onShowResolved,
    canManageNotifications,
}: {
    onShowResolved: () => void;
    canManageNotifications: boolean;
}) {
    return (
        <div className="a-empty">
            <div className="empty">
                <svg
                    className="art"
                    width="168"
                    height="112"
                    viewBox="0 0 168 112"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    aria-hidden="true"
                >
                    <path d="M120 14a12 12 0 1 0 12 15 10 10 0 0 1-12-15z" />
                    <circle cx="36" cy="22" r="1.2" fill="currentColor" />
                    <circle cx="58" cy="10" r="1" fill="currentColor" />
                    <circle cx="148" cy="44" r="1" fill="currentColor" />
                    <rect x="44" y="40" width="80" height="16" rx="4" />
                    <rect x="44" y="60" width="80" height="16" rx="4" />
                    <rect x="44" y="80" width="80" height="16" rx="4" />
                    <path d="M54 48h18M54 68h18M54 88h18" />
                    <circle className="art-ok" cx="112" cy="48" r="2.5" stroke="none" />
                    <circle className="art-ok" cx="112" cy="68" r="2.5" stroke="none" />
                    <circle className="art-ok" cx="112" cy="88" r="2.5" stroke="none" />
                    <path d="M20 104h128" strokeDasharray="2 5" />
                </svg>
                <h2 className="empty-title">Nothing needs attention</h2>
                <p>Fastploy opens an Alert when an App, a Server or a Backup has a problem.</p>
                <div className="a-empty-actions">
                    <Button size="sm" variant="outline" onClick={onShowResolved}>
                        Resolved Alerts
                    </Button>
                    {canManageNotifications && (
                        <Button size="sm" variant="ghost" asChild>
                            <Link href="/settings/notifications">
                                <IconBellRingingFilled aria-hidden />
                                Notification settings
                            </Link>
                        </Button>
                    )}
                </div>
            </div>
        </div>
    );
}

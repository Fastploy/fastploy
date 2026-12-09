import { alertsContracts } from "@/shared/contracts/app/alerts";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import AlertsList from "./alerts-list";

/** The Alerts the person sees; a live `alert` change reads them again. */
export default function AlertsPage() {
    const { permissions } = usePermissions();
    return (
        <PageShell>
            <PageHeader
                title="Alerts"
                description={
                    <span className="inline-flex items-center gap-2">
                        Problems Fastploy found in your Apps, Servers and Backups.
                        <HelpHint label="How long Alerts stay">Resolved Alerts stay here for 7 days.</HelpHint>
                    </span>
                }
                actions={
                    permissions?.can.manageOrganization && (
                        <Button asChild variant="outline">
                            <Link href="/settings/notifications">Notification settings</Link>
                        </Button>
                    )
                }
            />
            <BreadcrumbSetter items={[{ name: "Alerts", url: "/alerts" }]} />
            <Alerts />
        </PageShell>
    );
}

function Alerts() {
    const alerts = useApiQuery(alertsContracts.listAlerts);
    if (alerts.data) return <AlertsList alerts={alerts.data} />;
    if (alerts.error) return <ErrorBlock presentation={presentFailure(alerts.error)} />;
    return <Skeleton className="h-40 w-full" />;
}

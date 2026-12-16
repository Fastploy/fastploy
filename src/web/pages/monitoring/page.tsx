import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { PageShell } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import MonitoringDashboard, { MonitoringPlaceholder } from "./monitoring-dashboard";

/** Usage across the Organization's Compute, and of the Apps and Volumes the person may read. */
export default function MonitoringPage() {
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Monitoring", url: "/monitoring" }]} />
            <Monitoring />
        </PageShell>
    );
}

function Monitoring() {
    const computes = useApiQuery(monitoringContracts.listMonitoringComputes);
    if (computes.data) return <MonitoringDashboard computeResources={computes.data} />;
    return (
        <MonitoringPlaceholder>
            {computes.error ? (
                <ErrorBlock presentation={presentFailure(computes.error)} />
            ) : (
                <Skeleton className="h-64 w-full" />
            )}
        </MonitoringPlaceholder>
    );
}

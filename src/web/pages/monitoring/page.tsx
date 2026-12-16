import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import MonitoringDashboard from "./monitoring-dashboard";

/** Usage across the Organization's Compute, and of the Apps and Volumes the person may read. */
export default function MonitoringPage() {
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Monitoring", url: "/monitoring" }]} />
            <MonitoringDashboard />
        </>
    );
}

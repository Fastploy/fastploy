import { IconServer2 as Server2 } from "@tabler/icons-react";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import type { MetricRange } from "@/shared/model/metrics.model";
import EmptyState from "@/web/components/custom/empty-state";
import { PageSection } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import ServerResourcesTable from "./server-resources-table";
import ServerUsageCharts from "./server-usage-charts";
import { RefreshNote, useMonitoringRefresh } from "./use-monitoring-refresh";

/** Usage over the chosen range for the Servers in view, then each Server as it is now. */
export default function ResourcesNodes({
    selectedComputeId,
    range,
    unreachable,
}: {
    selectedComputeId?: string;
    range: MetricRange;
    /** Why the list may be empty: a Compute in view that Fastploy can't reach. */
    unreachable?: string;
}) {
    const {
        data: updatedNodeResources,
        stale,
        loading,
    } = useMonitoringRefresh(monitoringContracts.getServerUsage, selectedComputeId, 5_000);

    if (loading) return <Skeleton className="h-64 w-full" />;
    if (!updatedNodeResources) {
        return (
            <PageSection title="Servers">
                <EmptyState icon={Server2} title="Usage unavailable right now" description="Retrying…" />
            </PageSection>
        );
    }

    if (updatedNodeResources.length === 0) {
        return (
            <PageSection title="Servers">
                <EmptyState
                    icon={Server2}
                    title={unreachable ?? (selectedComputeId ? "No Servers on this Compute" : "No Servers yet")}
                    description={unreachable && "Usage shows once it's back."}
                />
            </PageSection>
        );
    }

    return (
        <div className="flex flex-col gap-4">
            <ServerUsageCharts key={range} range={range} computeId={selectedComputeId} />
            <ServerResourcesTable
                nodes={updatedNodeResources}
                selectedComputeId={selectedComputeId}
                note={<RefreshNote stale={stale} />}
            />
        </div>
    );
}

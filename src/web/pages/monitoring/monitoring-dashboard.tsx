import { type ReactNode, useState } from "react";
import type { MetricRange } from "@/shared/model/metrics.model";
import { MetricRangePicker } from "@/web/components/custom/metric-chart-card";
import PageHeader from "@/web/components/custom/page-header";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import AppResourceMonitoring from "./app-monitoring";
import AppVolumeMonitoring from "./app-volumes-monitoring";
import ResourceNodes from "./monitoring-servers";

const ALL_CLUSTERS = "all";
const TITLE = "Monitoring";
const DESCRIPTION = "Usage across your Compute, live and over the last 30 days.";

/** The page while its Compute list loads or failed: the same header, without the pickers that need the list. */
export function MonitoringPlaceholder({ children }: { children: ReactNode }) {
    return (
        <div className="flex flex-col gap-8">
            <PageHeader title={TITLE} description={DESCRIPTION} />
            {children}
        </div>
    );
}

/** The Compute picker and range over Servers', Apps' and Volumes' usage, each section reading its own. */
export default function MonitoringDashboard({
    computeResources,
}: {
    computeResources: { id: string; name: string; status: string }[];
}) {
    const [selection, setSelection] = useState(ALL_CLUSTERS);
    const [range, setRange] = useState<MetricRange>("1h");
    const selectedComputeId = selection === ALL_CLUSTERS ? undefined : selection;
    const selectedComputeName = computeResources.find(({ id }) => id === selectedComputeId)?.name;
    const unreachable = unreachableTitle(computeResources, selectedComputeId);

    return (
        <div className="flex flex-col gap-8">
            <PageHeader
                title={TITLE}
                description={DESCRIPTION}
                actions={
                    <div className="flex flex-wrap items-center gap-2">
                        <MetricRangePicker value={range} onChange={setRange} />
                        <Select value={selection} onValueChange={setSelection}>
                            <SelectTrigger aria-label="Compute" className="w-[200px]">
                                <SelectValue>{selectedComputeName ?? "All Compute"}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value={ALL_CLUSTERS}>All Compute</SelectItem>
                                {computeResources.map((compute) => (
                                    <SelectItem key={compute.id} value={compute.id}>
                                        {compute.name}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                }
            />
            <ResourceNodes
                key={`nodes-${selection}`}
                selectedComputeId={selectedComputeId}
                range={range}
                unreachable={unreachable}
            />
            <AppResourceMonitoring
                key={`apps-${selection}`}
                selectedComputeId={selectedComputeId}
                unreachable={unreachable}
            />
            <AppVolumeMonitoring
                key={`volumes-${selection}`}
                selectedComputeId={selectedComputeId}
                unreachable={unreachable}
            />
        </div>
    );
}

/** Empty lists from Compute Fastploy can't reach right now say so, instead of claiming there is nothing. */
function unreachableTitle(computes: { id: string; name: string; status: string }[], selectedComputeId?: string) {
    const down = computes.filter(
        ({ id, status }) => status !== "READY" && (!selectedComputeId || id === selectedComputeId),
    );
    if (down.length === 0) return undefined;
    return down.length === 1 ? `Can't reach ${down[0].name}` : `Can't reach ${down.length} Compute`;
}

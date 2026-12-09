import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import { environmentLabel } from "@/shared/format/environment";
import type { AppMonitoringUsageModel } from "@/shared/model/app-monitoring-usage.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { AppDetailLink } from "@/web/components/custom/app-detail-link";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import EmptyState from "@/web/components/custom/empty-state";
import { PageSection } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/web/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { formatCores } from "./monitoring.utils";
import { RefreshNote, useMonitoringRefresh } from "./use-monitoring-refresh";

/** Running Replicas out of the wanted number, or the autoscaling range: "2/3", "2 (1–3)". */
function replicaSummary(item: AppMonitoringUsageModel) {
    return item.autoscalingEnabled
        ? `${item.currentReplicas} (${item.autoscalingMinReplicas}–${item.autoscalingMaxReplicas})`
        : `${item.currentReplicas}/${item.replicas}`;
}

export default function AppResourceMonitoring({
    selectedComputeId,
    unreachable,
}: {
    selectedComputeId?: string;
    /** Why the list may be empty: a Compute in view that Fastploy can't reach. */
    unreachable?: string;
}) {
    const {
        data: updatedAppUsage,
        stale,
        loading,
    } = useMonitoringRefresh(monitoringContracts.getAppUsage, selectedComputeId, 10_000);
    const paged = usePagedItems(updatedAppUsage ?? []);

    if (loading) return <Skeleton className="h-40 w-full" />;
    if (!updatedAppUsage) {
        return (
            <PageSection title="Apps">
                <EmptyState title="Usage unavailable right now" description="Retrying…" />
            </PageSection>
        );
    }

    const showCompute = !selectedComputeId && new Set(updatedAppUsage.map(({ computeName }) => computeName)).size > 1;

    return (
        <PageSection title="Apps" actions={<RefreshNote stale={stale} />}>
            {updatedAppUsage.length === 0 ? (
                <EmptyState
                    title={unreachable ?? (selectedComputeId ? "No Apps on this Compute" : "No Apps yet")}
                    description={unreachable && "Usage shows once it's back."}
                />
            ) : (
                <div>
                    <div className="overflow-hidden rounded-xl border bg-card">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>App</TableHead>
                                    <TableHead>Status</TableHead>
                                    {showCompute && <TableHead>Compute</TableHead>}
                                    <TableHead className="text-right">Replicas</TableHead>
                                    <TableHead className="text-right">CPU</TableHead>
                                    <TableHead className="text-right">Memory</TableHead>
                                    <TableHead>
                                        <span className="sr-only">Open</span>
                                    </TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {paged.items.map((item) => (
                                    <TableRow key={item.appId}>
                                        <TableCell className="min-w-[180px]">
                                            <span className="block truncate text-heading-14">{item.appName}</span>
                                            <span className="block truncate text-copy-13 text-muted-foreground">
                                                {item.projectName} · {environmentLabel(item.environmentName)}
                                            </span>
                                        </TableCell>
                                        <TableCell>
                                            <AppStatusIndicator appId={item.appId} showLabel={true} />
                                        </TableCell>
                                        {showCompute && (
                                            <TableCell className="whitespace-nowrap text-muted-foreground">
                                                {item.computeName}
                                            </TableCell>
                                        )}
                                        <TableCell
                                            className="text-right text-copy-13 tabular-nums"
                                            title={item.autoscalingEnabled ? "Running (autoscaling range)" : undefined}
                                        >
                                            {replicaSummary(item)}
                                        </TableCell>
                                        <TableCell className="text-right">
                                            <Tooltip delayDuration={200}>
                                                <TooltipTrigger asChild>
                                                    <span className="text-copy-13 tabular-nums">
                                                        {item.cpuUsagePercent.toFixed(1)}%
                                                    </span>
                                                </TooltipTrigger>
                                                <TooltipContent>
                                                    <p>{formatCores(item.cpuUsage)}</p>
                                                </TooltipContent>
                                            </Tooltip>
                                        </TableCell>
                                        <TableCell className="text-right text-copy-13 tabular-nums">
                                            {SizeConverter.convertBytesToReadableSize(item.ramUsageBytes)}
                                        </TableCell>
                                        <TableCell>
                                            <AppDetailLink
                                                projectId={item.projectId}
                                                environmentId={item.environmentId}
                                                appId={item.appId}
                                                label={`Open ${item.appName}`}
                                            />
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                    {paged.pager}
                </div>
            )}
        </PageSection>
    );
}

import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import type { AppVolumeMonitoringUsageModel } from "@/shared/model/app-volume-monitoring-usage.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { AppDetailLink } from "@/web/components/custom/app-detail-link";
import EmptyState from "@/web/components/custom/empty-state";
import { PageSection } from "@/web/components/custom/page-header";
import { Progress } from "@/web/components/ui/progress";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/web/components/ui/table";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { usageTone } from "@/web/lib/utils/usage-tone.utils";
import { RefreshNote, useMonitoringRefresh } from "./use-monitoring-refresh";

type AppVolumeMonitoringUsageExtendedModel = AppVolumeMonitoringUsageModel & {
    usedPercentage: number;
};

/** An App's own Volumes, each with how full it is; shared Volumes show under the App that owns them. */
function toExtendedModel(input?: AppVolumeMonitoringUsageModel[]): AppVolumeMonitoringUsageExtendedModel[] | undefined {
    return input
        ?.filter((volume) => !!volume.isBaseVolume)
        .map((item) => ({
            ...item,
            usedPercentage: Math.round((item.usedBytes / item.capacityBytes) * 100),
        }));
}

export default function AppVolumeMonitoring({
    selectedComputeId,
    unreachable,
}: {
    selectedComputeId?: string;
    /** Why the list may be empty: a Compute in view that Fastploy can't reach. */
    unreachable?: string;
}) {
    const { data, stale, loading } = useMonitoringRefresh(
        monitoringContracts.getVolumeUsage,
        selectedComputeId,
        10_000,
    );
    const updatedVolumeUsage = toExtendedModel(data);

    if (loading) return <Skeleton className="h-40 w-full" />;
    if (!updatedVolumeUsage) {
        return (
            <PageSection title="Volumes">
                <EmptyState title="Usage unavailable right now" description="Retrying…" />
            </PageSection>
        );
    }

    return (
        <PageSection title="Volumes" actions={<RefreshNote stale={stale} />}>
            {updatedVolumeUsage.length === 0 ? (
                <EmptyState
                    title={unreachable ?? (selectedComputeId ? "No Volumes on this Compute" : "No Volumes yet")}
                    description={unreachable && "Usage shows once it's back."}
                />
            ) : (
                <VolumeUsageTable volumes={updatedVolumeUsage} selectedComputeId={selectedComputeId} />
            )}
        </PageSection>
    );
}

function VolumeUsageTable({
    volumes,
    selectedComputeId,
}: {
    volumes: AppVolumeMonitoringUsageExtendedModel[];
    selectedComputeId?: string;
}) {
    const totalUsedBytes = volumes.reduce((acc, item) => acc + item.usedBytes, 0);
    const totalCapacityBytes = volumes.reduce((acc, item) => acc + item.capacityBytes, 0);
    const showCompute = !selectedComputeId && new Set(volumes.map(({ computeName }) => computeName)).size > 1;
    const paged = usePagedItems(volumes);
    return (
        <div>
            <div className="overflow-hidden rounded-xl border bg-card">
                <Table>
                    {totalUsedBytes && totalCapacityBytes ? (
                        <TableCaption>
                            {SizeConverter.convertBytesToReadableSize(totalUsedBytes)} of{" "}
                            {SizeConverter.convertBytesToReadableSize(totalCapacityBytes)} used across {volumes.length}{" "}
                            {volumes.length === 1 ? "Volume" : "Volumes"}
                        </TableCaption>
                    ) : null}
                    <TableHeader>
                        <TableRow>
                            {showCompute && <TableHead>Compute</TableHead>}
                            <TableHead>Project</TableHead>
                            <TableHead>App</TableHead>
                            <TableHead>Mount path</TableHead>
                            <TableHead>Capacity</TableHead>
                            <TableHead></TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {paged.items.map((item) => (
                            <TableRow key={`${item.appId}:${item.mountPath}`}>
                                {showCompute && <TableCell className="whitespace-nowrap">{item.computeName}</TableCell>}
                                <TableCell>{item.projectName}</TableCell>
                                <TableCell>{item.appName}</TableCell>
                                <TableCell className="font-mono text-xs text-muted-foreground">
                                    {item.mountPath}
                                </TableCell>
                                <TableCell className="space-y-1">
                                    <div className="flex justify-between text-label-12 text-muted-foreground tabular-nums">
                                        <span>{item.usedPercentage}%</span>
                                        <span>
                                            {SizeConverter.convertBytesToReadableSize(item.usedBytes)} /{" "}
                                            {SizeConverter.convertBytesToReadableSize(item.capacityBytes)}
                                        </span>
                                    </div>
                                    <Progress value={item.usedPercentage} tone={usageTone(item.usedPercentage)} />
                                </TableCell>
                                <TableCell>
                                    <AppDetailLink
                                        projectId={item.projectId}
                                        environmentId={item.environmentId}
                                        appId={item.appId}
                                        label={`Open ${item.appName} storage`}
                                        section="storage"
                                    />
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </div>
            {paged.pager}
        </div>
    );
}

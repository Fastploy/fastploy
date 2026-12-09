import type { ServerResourceModel } from "@/shared/model/server-resource.model";
import { DISK_USAGE_THRESHOLDS, diskUsage } from "@/shared/utils/disk-usage.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { Progress } from "@/web/components/ui/progress";
import { TableCell } from "@/web/components/ui/table";
import { usageTone } from "@/web/lib/utils/usage-tone.utils";
import { cn } from "@/web/lib/utils/utils";

type ResourceMetric = "cpu" | "ram" | "storage";
type MetricDisplay = {
    used: number;
    capacity: number;
    detail: string;
    thresholds?: { warn: number; critical: number };
};

function toPercent(used: number, capacity: number) {
    return capacity > 0 ? (used / capacity) * 100 : 0;
}

const metricDisplays: Record<ResourceMetric, (resource: ServerResourceModel) => MetricDisplay> = {
    cpu: (resource) => ({
        used: resource.cpuUsage,
        capacity: resource.cpuCapacity,
        detail: `${resource.cpuUsage.toFixed(2)} / ${resource.cpuCapacity} cores`,
    }),
    ram: (resource) => ({
        used: resource.ramUsage,
        capacity: resource.ramCapacity,
        detail: `${SizeConverter.convertBytesToReadableSize(resource.ramUsage)} / ${SizeConverter.convertBytesToReadableSize(resource.ramCapacity)}`,
    }),
    storage: (resource) => {
        const { used, capacity } = diskUsage(resource);
        return {
            used,
            capacity,
            thresholds: DISK_USAGE_THRESHOLDS,
            detail: `${SizeConverter.convertBytesToReadableSize(used)} / ${SizeConverter.convertBytesToReadableSize(capacity)}`,
        };
    },
};

export default function ServerResourceUsageCell({
    resource,
    metric,
    className,
}: {
    resource?: ServerResourceModel;
    metric: ResourceMetric;
    className?: string;
}) {
    if (!resource) return <TableCell className={className}>—</TableCell>;

    const { used, capacity, detail, thresholds } = metricDisplays[metric](resource);
    if (capacity <= 0) return <TableCell className={className}>—</TableCell>;

    const percentage = toPercent(used, capacity);
    return (
        <TableCell className={cn("min-w-[220px]", className)}>
            <div className="space-y-1">
                <div className="flex justify-between gap-2 text-label-12 text-muted-foreground tabular-nums">
                    <span>{percentage.toFixed(0)}%</span>
                    <span>{detail}</span>
                </div>
                <Progress value={percentage} tone={usageTone(percentage, thresholds)} />
            </div>
        </TableCell>
    );
}

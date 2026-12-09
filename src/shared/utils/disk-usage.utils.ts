import type { ServerResourceModel } from "@/shared/model/server-resource.model";

type DiskFields = Pick<ServerResourceModel, "diskUsageAbsolut" | "diskUsageCapacity">;

/**
 * A Server's disk turns amber at 80% and red at 90%, as CPU and memory do: under a tenth free, its Agent reports disk
 * pressure, and before that it has already removed unused images to keep the root's reserve free.
 */
export const DISK_USAGE_THRESHOLDS = { warn: 80, critical: 90 };

/** One or more Servers' disks as people read them: what is used of their size. */
export function diskUsage(...disks: DiskFields[]) {
    const total = (field: keyof DiskFields) => disks.reduce((sum, disk) => sum + (disk[field] ?? 0), 0);
    const used = total("diskUsageAbsolut");
    const capacity = total("diskUsageCapacity");
    return { used, capacity, usedPercent: capacity > 0 ? (used / capacity) * 100 : 0 };
}

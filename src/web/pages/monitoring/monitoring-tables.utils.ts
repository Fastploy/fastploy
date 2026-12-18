import type { OutputOf } from "@/shared/api/client";
import type { monitoringContracts } from "@/shared/contracts/app/monitoring";
import { formatBytesOf } from "@/shared/format/number";
import type { AppMonitoringUsageModel } from "@/shared/model/app-monitoring-usage.model";
import { foldsAt } from "@/web/lib/utils/list-limit.utils";

/** Running Replicas of the wanted number, or of the autoscaling range: "2 of 3", "2 of 1–3". */
export function replicaSummary(item: AppMonitoringUsageModel) {
    return item.autoscalingEnabled
        ? `${item.currentReplicas} of ${item.autoscalingMinReplicas}–${item.autoscalingMaxReplicas}`
        : `${item.currentReplicas} of ${item.replicas}`;
}

/** The busiest first: the most of its Compute's CPU, then the most memory; one not measured yet goes last. */
export function busiestApps(apps: AppMonitoringUsageModel[]) {
    return apps.toSorted(
        (a, b) =>
            Number(b.measured) - Number(a.measured) ||
            b.cpuUsagePercent - a.cpuUsagePercent ||
            b.ramUsageBytes - a.ramUsageBytes,
    );
}

export type VolumeUsage = OutputOf<typeof monitoringContracts.getVolumeUsage>[number];

/** An App's own Volumes; a shared Volume shows once, under the App that owns it. */
export const ownVolumes = (volumes: VolumeUsage[]) => volumes.filter(({ isBaseVolume }) => isBaseVolume);

/** "4.2 GB of 20 GB · 7 Volumes", the Volumes' count beside their heading. */
export function volumesCount(volumes: VolumeUsage[]) {
    if (volumes.length === 0) return undefined;
    const used = volumes.reduce((sum, { usedBytes }) => sum + usedBytes, 0);
    const capacity = volumes.reduce((sum, { capacityBytes }) => sum + capacityBytes, 0);
    const noun = volumes.length === 1 ? "Volume" : "Volumes";
    return `${formatBytesOf(used, capacity)} · ${volumes.length} ${noun}`;
}

export type RowLimit = { total: number; shown: number; folds: boolean; open: boolean; toggle: () => void };

/**
 * A table's first rows and the rest behind one button, as MoreRows does for lists: folding away a single row saves
 * nothing, so the table folds only when two or more would hide. The page keeps `open`, so a new range or Compute
 * keeps a table as it was.
 */
export function rowLimit(total: number, limit: number, open: boolean, toggle: () => void): RowLimit {
    const folds = foldsAt(total, limit);
    return { total, shown: folds && !open ? limit : total, folds, open, toggle };
}

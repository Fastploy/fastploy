import { DISK_USAGE_THRESHOLDS } from "@/shared/utils/disk-usage.utils";
import type { ProgressTone } from "@/web/components/ui/progress";

/** Where a Server's use turns amber and red: CPU and memory as the Compute page's meters, a disk at its own levels. */
export const USAGE_LEVELS = {
    cpuPercent: { warn: 70, critical: 90 },
    ramPercent: { warn: 70, critical: 90 },
    diskPercent: DISK_USAGE_THRESHOLDS,
} as const;

/**
 * Usage in the design's terms: plain ink while healthy, amber from the warn threshold, red when critical. A meter
 * takes a colour only when its value means something, so a filling disk stands out. Never orange, which means deploy.
 */
export function usageTone(
    percent: number,
    thresholds: { warn: number; critical: number } = { warn: 80, critical: 90 },
): ProgressTone {
    if (percent >= thresholds.critical) return "danger";
    if (percent >= thresholds.warn) return "warning";
    return "neutral";
}

const TONE_TEXT = {
    warning: "text-warn-text",
    danger: "text-danger-text",
} as const;

/** The percentage wears the same colour as its bar, so a filling disk is read before it is full. */
export function usageTextClass(percent: number, thresholds?: { warn: number; critical: number }) {
    const tone = usageTone(percent, thresholds);
    return tone === "warning" || tone === "danger" ? TONE_TEXT[tone] : undefined;
}

import type { ProgressTone } from "@/web/components/ui/progress";

/**
 * Traffic-light usage: green while healthy, amber from the warn threshold, red when critical.
 * A resource that is filling up changes colour before it runs out. Never brand orange, which
 * means deploy.
 */
export function usageTone(
    percent: number,
    thresholds: { warn: number; critical: number } = { warn: 80, critical: 90 },
): ProgressTone {
    if (percent >= thresholds.critical) return "danger";
    if (percent >= thresholds.warn) return "warning";
    return "success";
}

/** The same traffic light as a chart colour. */
export function usageColor(percentage: number, thresholds?: { warn: number; critical: number }) {
    return `hsl(var(--${usageTone(percentage, thresholds)}))`;
}

const TONE_TEXT = {
    success: "text-success",
    warning: "text-warning",
    danger: "text-danger",
} as const;

/** The percentage wears the same colour as its bar, so a filling disk is read before it is full. */
export function usageTextClass(percent: number, thresholds?: { warn: number; critical: number }) {
    const tone = usageTone(percent, thresholds);
    return tone === "success" || tone === "warning" || tone === "danger" ? TONE_TEXT[tone] : undefined;
}

import type { SecuritySeverity, SecurityState } from "@/shared/utils/server-security-findings.utils";

type Tone = "destructive" | "warning" | "success" | "neutral";

/** Red is kept for what is already dangerous; amber for what should be fixed soon. */
export const severityBadges: Record<SecuritySeverity, { label: string; tone: Tone }> = {
    critical: { label: "Critical", tone: "destructive" },
    high: { label: "High", tone: "warning" },
    medium: { label: "Medium", tone: "warning" },
    low: { label: "Low", tone: "neutral" },
};

export const stateBadges: Record<SecurityState, { label: string; tone: Tone }> = {
    AT_RISK: { label: "At risk", tone: "destructive" },
    NEEDS_ATTENTION: { label: "Needs attention", tone: "warning" },
    PROTECTED: { label: "Protected", tone: "success" },
};

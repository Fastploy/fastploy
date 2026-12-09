import { isInProgress, type StatusTone, statusTone } from "@/shared/status/tone";

const TONE_DOT: Record<StatusTone, string> = {
    success: "bg-success",
    destructive: "bg-danger",
    info: "bg-info",
    warning: "bg-warning",
    neutral: "bg-muted-foreground",
};

/** Background class for a status dot beside a name, pulsing while work is in flight. */
export function statusDotClass(status?: string | null): string {
    const tone = TONE_DOT[statusTone(status)];
    return isInProgress(status) ? `${tone} animate-pulse` : tone;
}

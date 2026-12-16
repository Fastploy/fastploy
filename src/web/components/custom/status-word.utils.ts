import { isInProgress, statusTone } from "@/shared/status/tone";

export type WordTone = "ok" | "warn" | "danger" | "off";

const WORD_TONE = { success: "ok", destructive: "danger", warning: "warn", info: "warn", neutral: "off" } as const;

/** The design's tone for a status: running ok, work in flight warm, a failure danger, anything else off. */
export function statusWordTone(status: string | undefined): WordTone {
    if (!status) return "off";
    if (isInProgress(status)) return "warn";
    return WORD_TONE[statusTone(status)];
}

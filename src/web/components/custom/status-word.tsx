import { isInProgress, statusTone } from "@/shared/status/tone";
import { cn } from "@/web/lib/utils/utils";

const WORD_TONE = { success: "ok", destructive: "danger", warning: "warn", info: "warn", neutral: "off" } as const;

/** The design's tone for a status: running ok, work in flight warm, a failure danger, anything else off. */
function wordTone(status: string | undefined) {
    if (!status) return "off";
    if (isInProgress(status)) return "warn";
    return WORD_TONE[statusTone(status)];
}

/** The design's status word: a dot and the state's word, in the state's colour. */
export function StatusWord({ status, label }: { status: string | undefined; label: string }) {
    const tone = wordTone(status);
    return (
        <span className={cn("status", tone !== "off" && `${tone}-text`)}>
            <span className={cn("dot", tone)} aria-hidden="true" />
            {label}
        </span>
    );
}

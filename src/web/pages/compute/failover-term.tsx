import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { cn } from "@/web/lib/utils/utils";
import type { failover } from "./compute-view.utils";

/** "Survives losing 1 Server", underlined as a term whose tooltip says why. */
export function FailoverTerm({ state }: { state: ReturnType<typeof failover> }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    className={cn(
                        "cp-term",
                        state.tone === "warn" && "text-warn-text",
                        state.tone === "danger" && "text-danger-text",
                    )}
                >
                    {state.text}
                </button>
            </TooltipTrigger>
            <TooltipContent>
                {state.text}
                <span className="tip-sub">{state.detail}</span>
            </TooltipContent>
        </Tooltip>
    );
}

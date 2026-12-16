import { IconHelpCircleFilled } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";

/**
 * A quiet "?" beside a label that explains it on hover or focus (the design's `.help-dot`): a button, so Tab reaches
 * it; it sits on the label's line instead of competing with the field, and a finger gets a larger hit area.
 */
export function HelpHint({ children, label = "More information" }: { children: ReactNode; label?: string }) {
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    aria-label={label}
                    className="help-dot shrink-0 transition-colors duration-fast focus-visible:focus-ring"
                >
                    <IconHelpCircleFilled />
                </button>
            </TooltipTrigger>
            <TooltipContent className="block font-normal">{children}</TooltipContent>
        </Tooltip>
    );
}

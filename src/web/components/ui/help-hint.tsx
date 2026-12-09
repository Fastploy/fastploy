import { IconHelpCircle } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";

/**
 * A quiet "?" beside a label that explains it on hover or focus. Muted and label-sized, so it
 * sits on the label's line instead of competing with the field.
 */
export function HelpHint({ children, label = "More information" }: { children: ReactNode; label?: string }) {
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    aria-label={label}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors duration-fast hover:text-foreground focus-visible:focus-ring"
                >
                    <IconHelpCircle className="size-3.5" />
                </button>
            </TooltipTrigger>
            <TooltipContent className="max-w-[350px]">{children}</TooltipContent>
        </Tooltip>
    );
}

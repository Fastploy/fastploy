import type { ReactNode } from "react";
import { Kbd } from "@/web/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useAppFrame } from "./app-frame";

/** A tooltip only while the sidebar is the rail, where it is the label; the full sidebar shows the label itself. */
export function RailTip({ label, keys, children }: { label: string; keys?: string[]; children: ReactNode }) {
    const { rail } = useAppFrame();
    // The tooltip stays mounted either way, so folding keeps the row, and the focus on it.
    return (
        <Tooltip open={rail ? undefined : false}>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent side="right" sideOffset={10}>
                {label}
                {keys?.map((key) => (
                    <Kbd key={key}>{key}</Kbd>
                ))}
            </TooltipContent>
        </Tooltip>
    );
}

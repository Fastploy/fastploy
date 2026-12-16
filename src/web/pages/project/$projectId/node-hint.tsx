import { isValidElement, type ReactNode, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";

/**
 * A canvas card's hint: shown on hover like any tooltip, and on focus or a tap too, so a keyboard or a phone reaches it.
 * A trigger that is not a button already becomes a tab stop, and its tap shows the hint instead of opening the App.
 */
export function NodeHint({
    label,
    sub,
    side,
    children,
}: {
    label: ReactNode;
    sub?: ReactNode;
    side?: "top" | "left";
    children: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const isButton = isValidElement(children) && children.type === "button";
    return (
        <Tooltip open={open} onOpenChange={setOpen}>
            <TooltipTrigger
                asChild
                {...(!isButton && {
                    tabIndex: 0,
                    "data-hint": "",
                    onClick: (event) => {
                        // The tooltip would close on its own click; a tap here means show the hint.
                        event.preventDefault();
                        event.stopPropagation();
                        setOpen(true);
                    },
                })}
            >
                {children}
            </TooltipTrigger>
            <TooltipContent side={side}>
                {label}
                {sub && <span className="tip-sub">{sub}</span>}
            </TooltipContent>
        </Tooltip>
    );
}

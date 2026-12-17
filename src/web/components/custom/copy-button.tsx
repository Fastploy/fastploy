import { IconCheck as Check, IconCopyFilled as Copy } from "@tabler/icons-react";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/web/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";

/** A ghost button that copies `value`; a `hint` shows on hover under the word Copy, such as where the value is used. */
export function CopyButton({
    value,
    label,
    className,
    hint,
}: {
    value: string;
    label: string;
    className?: string;
    hint?: ReactNode;
}) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = setTimeout(() => setCopied(false), 1_500);
        return () => clearTimeout(timer);
    }, [copied]);

    const button = (
        <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("size-7 shrink-0 text-muted-foreground hover:text-foreground", className)}
            aria-label={`Copy ${label}`}
            onClick={Actions.handler(async () => {
                await navigator.clipboard.writeText(value);
                setCopied(true);
            }, `Unable to copy ${label}.`)}
        >
            {copied ? <Check className="text-success" /> : <Copy />}
            <span className="sr-only" aria-live="polite">
                {copied ? `${label} copied` : ""}
            </span>
        </Button>
    );
    if (!hint) return button;
    return (
        <Tooltip>
            <TooltipTrigger asChild>{button}</TooltipTrigger>
            <TooltipContent>
                Copy
                <span className="tip-sub">{hint}</span>
            </TooltipContent>
        </Tooltip>
    );
}

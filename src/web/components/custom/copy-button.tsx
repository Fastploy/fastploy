import { IconCheck as Check, IconCopyFilled as Copy } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { Button } from "@/web/components/ui/button";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";

export function CopyButton({ value, label, className }: { value: string; label: string; className?: string }) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = setTimeout(() => setCopied(false), 1_500);
        return () => clearTimeout(timer);
    }, [copied]);

    return (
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
}

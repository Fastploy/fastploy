import { CopyButton } from "@/web/components/custom/copy-button";
import { cn } from "@/web/lib/utils/utils";

/** Inline code with a copy button. `copyValue` copies something other than the text shown, such as a full commit SHA. */
export function Code({
    children,
    copyValue,
    label = "value",
    className,
}: {
    children: string | null | undefined;
    copyValue?: string;
    label?: string;
    className?: string;
}) {
    if (!children) return null;
    return (
        <span className="inline-flex items-center gap-1">
            <code className={cn("relative rounded bg-muted px-1 py-1 font-mono text-sm font-semibold", className)}>
                {children}
            </code>
            <CopyButton value={copyValue ?? children} label={label} />
        </span>
    );
}

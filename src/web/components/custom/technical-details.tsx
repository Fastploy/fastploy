import { cn } from "@/web/lib/utils/utils";

/** Raw text behind a plain sentence, such as what a registry or a Server said, folded until someone opens it. */
export function TechnicalDetails({ children, className }: { children: string; className?: string }) {
    return (
        <details className={cn("text-copy-13", className)}>
            <summary className="w-fit cursor-pointer text-tertiary hover:text-foreground">Technical details</summary>
            <pre className="mt-2 whitespace-pre-wrap wrap-anywhere rounded-md bg-surface-input px-3 py-2 font-mono text-label-12 text-muted-foreground">
                {children}
            </pre>
        </details>
    );
}

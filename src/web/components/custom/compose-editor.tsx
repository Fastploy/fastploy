import { lazy, Suspense } from "react";
import { Skeleton } from "@/web/components/ui/skeleton";
import { cn } from "@/web/lib/utils/utils";

// CodeMirror is large, so it loads only when an editor renders.
const ComposeCodeEditor = lazy(() =>
    import("./compose-code-editor").then((module) => ({ default: module.ComposeCodeEditor })),
);

export function ComposeEditor({
    value,
    onChange,
    readOnly = false,
    className,
}: {
    value: string;
    onChange?: (value: string) => void;
    readOnly?: boolean;
    className?: string;
}) {
    return (
        <div
            className={cn(
                "overflow-hidden rounded-lg border border-border bg-background transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-1 focus-within:ring-ring",
                className,
            )}
        >
            <Suspense fallback={<Skeleton className="h-[460px] rounded-none" />}>
                <ComposeCodeEditor value={value} onChange={onChange} readOnly={readOnly} />
            </Suspense>
        </div>
    );
}

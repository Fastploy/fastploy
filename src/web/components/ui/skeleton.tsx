import { cn } from "@/web/lib/utils/utils";

function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
    return <div className={cn("animate-pulse rounded-md bg-muted", className)} {...props} />;
}

const ROWS = ["first", "second", "third"];

/** Three placeholder rows shaped like the list that is still loading, so nothing jumps when it arrives. */
function SkeletonRows({ className, label = "Loading" }: { className?: string; label?: string }) {
    return (
        <div role="status" aria-label={label} className={cn("divide-y overflow-hidden rounded-lg border", className)}>
            {ROWS.map((row) => (
                <div key={row} className="flex h-row-lg items-center gap-3 px-3">
                    <Skeleton className="h-3.5 w-40" />
                    <Skeleton className="ml-auto h-3 w-16" />
                </div>
            ))}
        </div>
    );
}

export { Skeleton, SkeletonRows };

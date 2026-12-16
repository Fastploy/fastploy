import { cn } from "@/web/lib/utils/utils";

function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
    // The design's `.skel`: a shimmer across the shape of what is loading.
    return <div className={cn("skel", className)} {...props} />;
}

const ROWS = ["first", "second", "third"];

/** Three placeholder rows shaped like the list that is still loading, so nothing jumps when it arrives. */
function SkeletonRows({ className, label = "Loading" }: { className?: string; label?: string }) {
    return (
        <div role="status" aria-label={label} className={cn("list-group", className)}>
            {ROWS.map((row) => (
                <div key={row} className="row">
                    <Skeleton className="h-3.5 w-40" />
                    <Skeleton className="ml-auto h-3 w-16" />
                </div>
            ))}
        </div>
    );
}

export { Skeleton, SkeletonRows };

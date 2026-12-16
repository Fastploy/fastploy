import { Skeleton } from "@/web/components/ui/skeleton";

/** Placeholder names: placeholders never reorder, and a key names each one. */
const slots = (count: number) => Array.from({ length: count }, (_, index) => `slot-${index + 1}`);

/**
 * A Settings page's sections while it loads, in the places they take: each section's name and line on the left and
 * its rows on the right, so nothing moves when the settings arrive.
 */
export function SectionsLoading({ sections = 2, rows = 2 }: { sections?: number; rows?: number }) {
    return (
        <div role="status" aria-label="Loading settings">
            {slots(sections).map((section) => (
                <div key={section} className="set-section">
                    <header className="grid content-start gap-2">
                        <Skeleton className="h-4 w-24" />
                        <Skeleton className="h-3.5 w-40" />
                    </header>
                    <div className="set-body">
                        {slots(rows).map((row) => (
                            <div key={row} className="set-row">
                                <div className="grid gap-1.5">
                                    <Skeleton className="h-3.5 w-32" />
                                    <Skeleton className="h-3 w-48" />
                                </div>
                                <Skeleton className="h-7 w-20" />
                            </div>
                        ))}
                    </div>
                </div>
            ))}
        </div>
    );
}

/** A list or table while it loads: its rows in the box they arrive in. */
export function ListLoading({ rows = 3 }: { rows?: number }) {
    return (
        <div role="status" aria-label="Loading" className="list-group">
            {slots(rows).map((row) => (
                <div key={row} className="row">
                    <Skeleton className="size-8 rounded-full" />
                    <div className="grid flex-1 gap-1.5">
                        <Skeleton className="h-3.5 w-40" />
                        <Skeleton className="h-3 w-56 max-w-full" />
                    </div>
                </div>
            ))}
        </div>
    );
}

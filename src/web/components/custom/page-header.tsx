import type { ReactNode } from "react";
import { Skeleton, SkeletonRows } from "@/web/components/ui/skeleton";
import { cn } from "@/web/lib/utils/utils";

export function PageShell({ children, className }: { children: ReactNode; className?: string }) {
    return <div className={cn("flex min-w-0 flex-col gap-section-gap", className)}>{children}</div>;
}

/** What a page looks like while it loads: its title, its description and a list. */
export function PageSkeleton() {
    return (
        <PageShell>
            <div role="status" aria-label="Loading page" className="space-y-2">
                <Skeleton className="h-6 w-48" />
                <Skeleton className="h-4 w-80 max-w-full" />
            </div>
            <SkeletonRows label="Loading content" />
        </PageShell>
    );
}

/** A titled group of cards inside a page or tab, on a tighter rhythm than PageShell. */
export function PageSection({
    title,
    fact,
    description,
    actions,
    children,
    className,
}: {
    title: string;
    /** Beside the title: a count or a short fact, such as "3" or "last hour". */
    fact?: ReactNode;
    description?: ReactNode;
    /** Right of the title, such as the "View all" link of a section that shows a list's first rows. */
    actions?: ReactNode;
    children: ReactNode;
    className?: string;
}) {
    return (
        <section className={cn("flex min-w-0 flex-col gap-3", className)}>
            <div className="flex min-w-0 items-center gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex min-w-0 items-baseline gap-3">
                        <h2 className="text-heading-16">{title}</h2>
                        {fact !== undefined && (
                            <span className="truncate text-copy-13 tabular-nums text-muted-foreground">{fact}</span>
                        )}
                    </div>
                    {description && <p className="text-copy-13 text-muted-foreground">{description}</p>}
                </div>
                {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
            </div>
            {children}
        </section>
    );
}

export default function PageHeader({
    leading,
    title,
    status,
    trailing,
    description,
    actions,
    className,
}: {
    leading?: ReactNode;
    title: string;
    status?: ReactNode;
    trailing?: ReactNode;
    description?: ReactNode;
    actions?: ReactNode;
    className?: string;
}) {
    return (
        <div className={cn("flex flex-col gap-4 md:flex-row md:items-start md:gap-6", className)}>
            <div className="flex min-w-0 flex-1 items-start gap-3">
                {leading && <div className="flex shrink-0 items-center">{leading}</div>}
                <div className="min-w-0 space-y-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
                        <h1 className="min-w-0 truncate text-heading-20" title={title}>
                            {title}
                        </h1>
                        {status}
                        {trailing}
                    </div>
                    {description && <p className="text-copy-13 text-muted-foreground">{description}</p>}
                </div>
            </div>
            {actions && (
                <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 md:justify-end">{actions}</div>
            )}
        </div>
    );
}

import { cn } from "@/web/lib/utils/utils";

export function Kpi({
    label,
    children,
    footer,
    className,
}: {
    label: string;
    children: React.ReactNode;
    footer?: React.ReactNode;
    className?: string;
}) {
    return (
        <div className={cn("space-y-1", className)}>
            <div className="text-copy-13 text-muted-foreground">{label}</div>
            <div className="flex items-baseline gap-2 text-heading-20 tabular-nums">{children}</div>
            {footer && <div className="text-copy-13 text-muted-foreground">{footer}</div>}
        </div>
    );
}

export function KpiUnit({ children }: { children: React.ReactNode }) {
    return <span className="text-copy-13 text-muted-foreground">{children}</span>;
}

import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentType, ReactNode } from "react";
import { cn } from "@/web/lib/utils/utils";

const emptyStateVariants = cva(
    "flex flex-col items-center justify-center rounded-xl border border-dashed border-border text-center",
    {
        variants: {
            size: {
                sm: "px-6 py-12",
                md: "px-6 py-16",
            },
        },
        defaultVariants: {
            size: "md",
        },
    },
);

interface EmptyStateProps extends VariantProps<typeof emptyStateVariants> {
    icon?: ComponentType<{ className?: string }>;
    title: string;
    description?: ReactNode;
    action?: ReactNode;
    className?: string;
}

export default function EmptyState({ icon: Icon, title, description, action, size, className }: EmptyStateProps) {
    return (
        <div className={cn(emptyStateVariants({ size }), className)}>
            {Icon && (
                <span className="mb-4 flex size-10 items-center justify-center rounded-lg border bg-surface-hover text-muted-foreground shadow-sm">
                    <Icon className="size-4" />
                </span>
            )}
            <p className="text-heading-14 text-foreground">{title}</p>
            {description && <p className="mt-2 max-w-md text-copy-13 text-muted-foreground">{description}</p>}
            {action && <div className="mt-6 flex flex-wrap items-center justify-center gap-2">{action}</div>}
        </div>
    );
}

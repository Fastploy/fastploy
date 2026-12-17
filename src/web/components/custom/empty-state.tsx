import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentType, ReactNode } from "react";
import { cn } from "@/web/lib/utils/utils";

// The design's `.empty`: a quiet surface with the object it waits for, one line of why, and the one thing to do.
const emptyStateVariants = cva("empty", {
    variants: {
        size: {
            sm: "py-12",
            md: "",
        },
    },
    defaultVariants: {
        size: "md",
    },
});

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
                <span className="art flex" aria-hidden="true">
                    <Icon className="size-6" />
                </span>
            )}
            <p className="empty-title">{title}</p>
            {description && <p>{description}</p>}
            {action && <div className="mt-2 flex flex-wrap items-center justify-center gap-2">{action}</div>}
        </div>
    );
}

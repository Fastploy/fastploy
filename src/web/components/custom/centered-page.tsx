import type { ComponentType, ReactNode } from "react";
import { cn } from "@/web/lib/utils/utils";

export default function CenteredPage({
    icon: Icon,
    mark,
    title,
    description,
    children,
    className,
}: {
    icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
    mark?: ReactNode;
    title: string;
    description?: string;
    children?: ReactNode;
    className?: string;
}) {
    return (
        <div className={cn("flex min-h-[calc(100dvh-8rem)] items-center justify-center px-4", className)}>
            <div className="flex w-[380px] max-w-full flex-col items-center gap-6">
                <div className="flex flex-col items-center gap-3 text-center">
                    {(mark || Icon) && (
                        <div className="flex size-12 items-center justify-center rounded-xl border bg-card text-muted-foreground shadow-sm">
                            {mark ?? (Icon ? <Icon className="size-5" aria-hidden={true} /> : null)}
                        </div>
                    )}
                    <div className="space-y-1">
                        <h1 className="text-heading-24">{title}</h1>
                        {description && <p className="text-copy-14 text-muted-foreground">{description}</p>}
                    </div>
                </div>
                {children}
            </div>
        </div>
    );
}

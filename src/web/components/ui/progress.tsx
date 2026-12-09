import * as ProgressPrimitive from "@radix-ui/react-progress";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

export type ProgressTone = "brand" | "success" | "warning" | "danger" | "info" | "neutral";

const toneClasses: Record<ProgressTone, string> = {
    brand: "bg-brand",
    success: "bg-success",
    warning: "bg-warning",
    danger: "bg-danger",
    info: "bg-info",
    neutral: "bg-foreground/60",
};

const Progress = React.forwardRef<
    React.ElementRef<typeof ProgressPrimitive.Root>,
    React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root> & { tone?: ProgressTone }
>(({ className, value, tone = "brand", ...props }, ref) => {
    return (
        <ProgressPrimitive.Root
            ref={ref}
            className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-accent", className)}
            {...props}
        >
            <ProgressPrimitive.Indicator
                className={cn("h-full w-full flex-1 rounded-full transition-all", toneClasses[tone])}
                style={{ transform: `translateX(-${100 - (value || 0)}%)` }}
            />
        </ProgressPrimitive.Root>
    );
});
Progress.displayName = ProgressPrimitive.Root.displayName;

export { Progress };

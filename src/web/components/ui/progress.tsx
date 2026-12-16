import * as ProgressPrimitive from "@radix-ui/react-progress";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

export type ProgressTone = "success" | "warning" | "danger" | "info" | "neutral";

// The design's `.meter`: 4px, ink by default, a state colour only when the value means something.
const toneClasses: Record<ProgressTone, string> = {
    success: "ok",
    warning: "warn",
    danger: "danger",
    info: "accent",
    neutral: "",
};

const Progress = React.forwardRef<
    React.ElementRef<typeof ProgressPrimitive.Root>,
    React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root> & { tone?: ProgressTone }
>(({ className, value, tone = "neutral", ...props }, ref) => {
    return (
        <ProgressPrimitive.Root ref={ref} className={cn("meter w-full", toneClasses[tone], className)} {...props}>
            <ProgressPrimitive.Indicator
                className="transition-[width] duration-base ease-standard"
                style={{ width: `${value || 0}%` }}
            />
        </ProgressPrimitive.Root>
    );
});
Progress.displayName = ProgressPrimitive.Root.displayName;

export { Progress };

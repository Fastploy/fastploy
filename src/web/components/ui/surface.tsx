import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

const surfaceVariants = cva("rounded-lg border border-border", {
    variants: {
        variant: {
            default: "bg-card text-card-foreground",
            subtle: "border bg-card text-card-foreground",
            interactive:
                "bg-card text-card-foreground transition-colors hover:bg-accent hover:text-accent-foreground active:bg-accent/80 focus-visible:focus-ring",
            floating: "bg-popover text-popover-foreground shadow-sm",
        },
    },
    defaultVariants: {
        variant: "default",
    },
});

interface SurfaceProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof surfaceVariants> {}

const Surface = React.forwardRef<HTMLDivElement, SurfaceProps>(({ className, variant, ...props }, ref) => (
    <div ref={ref} className={cn(surfaceVariants({ variant }), className)} {...props} />
));
Surface.displayName = "Surface";

export { Surface };

import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

// The design's grouped block: --surface with one hairline, 12px corners.
const surfaceVariants = cva("rounded-xl", {
    variants: {
        variant: {
            default: "bg-surface text-ink shadow-hairline",
            subtle: "bg-surface text-ink shadow-hairline",
            interactive:
                "bg-surface text-ink shadow-hairline transition-colors duration-fast hover:bg-hover focus-visible:focus-ring",
            floating: "menu",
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

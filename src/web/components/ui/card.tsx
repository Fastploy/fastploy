import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

import { cn } from "@/web/lib/utils/utils";

// Clip full-bleed children to the card radius; overlays render through portals.
const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(({ className, ...props }, ref) => (
    <div
        ref={ref}
        data-slot="card"
        className={cn("overflow-hidden rounded-xl border bg-card text-card-foreground", className)}
        {...props}
    />
));
Card.displayName = "Card";

interface CardHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
    /** An icon or logo shown before the title block. */
    leading?: React.ReactNode;
    actions?: React.ReactNode;
}

/** Use `leading` and `actions` instead of hand-rolling a `flex-row justify-between` header. */
const CardHeader = React.forwardRef<HTMLDivElement, CardHeaderProps>(
    ({ className, leading, actions, children, ...props }, ref) => {
        if (!leading && !actions) {
            return (
                <div
                    ref={ref}
                    data-slot="card-header"
                    className={cn("flex flex-col space-y-1 px-6 pb-3 pt-6", className)}
                    {...props}
                >
                    {children}
                </div>
            );
        }
        return (
            <div
                ref={ref}
                data-slot="card-header"
                className={cn("flex flex-row flex-wrap items-start gap-x-4 gap-y-3 px-6 pb-3 pt-6", className)}
                {...props}
            >
                {leading && <div className="flex shrink-0 items-center">{leading}</div>}
                {/* On a narrow card the actions wrap under the title rather than squeezing it to a word a line. */}
                <div className="min-w-0 flex-[1_1_12rem] space-y-1">{children}</div>
                {actions && (
                    <div data-slot="card-actions" className="flex shrink-0 items-center gap-2">
                        {actions}
                    </div>
                )}
            </div>
        );
    },
);
CardHeader.displayName = "CardHeader";

const cardTitleVariants = cva("", {
    variants: {
        variant: {
            /** Standard section heading. Pairs with CardDescription. */
            default: "text-heading-14",
            /** Small muted label for stat and chart panels. */
            muted: "text-copy-13 text-muted-foreground",
        },
    },
    defaultVariants: {
        variant: "default",
    },
});

interface CardTitleProps extends React.HTMLAttributes<HTMLHeadingElement>, VariantProps<typeof cardTitleVariants> {}

const CardTitle = React.forwardRef<HTMLParagraphElement, CardTitleProps>(({ className, variant, ...props }, ref) => (
    <h3 ref={ref} className={cn(cardTitleVariants({ variant }), className)} {...props} />
));
CardTitle.displayName = "CardTitle";

const CardDescription = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    ({ className, ...props }, ref) => (
        <div ref={ref} className={cn("text-copy-13 text-muted-foreground", className)} {...props} />
    ),
);
CardDescription.displayName = "CardDescription";

const CardContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    ({ className, ...props }, ref) => (
        <div ref={ref} data-slot="card-content" className={cn("px-6 pb-6 pt-0", className)} {...props} />
    ),
);
CardContent.displayName = "CardContent";

const CardFooter = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    ({ className, ...props }, ref) => (
        <div
            ref={ref}
            data-slot="card-footer"
            className={cn("flex items-center px-6 pb-6 pt-0", className)}
            {...props}
        />
    ),
);
CardFooter.displayName = "CardFooter";

export { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle };

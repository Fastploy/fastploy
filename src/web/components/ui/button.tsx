import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

const buttonVariants = cva(
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-control text-button-13 ring-offset-background transition-[background-color,border-color,color,transform] duration-fast focus-visible:focus-ring active:translate-y-px disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
    {
        variants: {
            variant: {
                default: "bg-primary text-primary-foreground hover:bg-primary/85",
                // Brand accent — reserved for the deploy action family.
                brand: "bg-brand-fill text-brand-foreground hover:bg-brand-strong",
                // Its text is `danger`, light enough to read on its own red tint; `destructive` itself read at 3.7:1.
                destructive: "bg-destructive/15 text-danger hover:bg-destructive/25",
                outline: "border border-border bg-transparent text-foreground hover:bg-surface-hover",
                secondary: "bg-surface-hover text-foreground hover:bg-surface-active",
                ghost: "hover:bg-surface-hover hover:text-accent-foreground",
                link: "text-foreground underline-offset-4 hover:underline",
            },
            size: {
                default: "h-[var(--button-height)] px-3",
                sm: "h-[var(--button-height-sm)] px-3",
                lg: "h-[var(--button-height-lg)] px-4",
                icon: "size-[var(--button-height)]",
                "icon-sm": "size-[var(--button-height-sm)]",
            },
        },
        defaultVariants: {
            variant: "default",
            size: "default",
        },
    },
);

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
    asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
    ({ className, variant, size, asChild = false, ...props }, ref) => {
        const Comp = asChild ? Slot : "button";
        return <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />;
    },
);
Button.displayName = "Button";

export { Button };
